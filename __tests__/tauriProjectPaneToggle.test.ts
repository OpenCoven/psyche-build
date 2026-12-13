import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const mainJs = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');

function functionSource(name: string): string {
  const start = mainJs.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start === -1) throw new Error(`missing function ${name}`);
  let depth = 0;
  for (let index = mainJs.indexOf('{', start); index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}' && --depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

type Pane = {
  id: string;
  projectId: string;
  worktreePath?: string;
  workspaceRoot?: string;
  kind?: string;
  hidden?: boolean;
  closing?: boolean;
};

function harness(
  threads: Pane[],
  options: { filesPane?: Pane; activate?: boolean; fallBackTo?: string; activation?: Promise<void> } = {},
) {
  const project = { id: 'p', root: '/repo', selectedWorktreePath: '/repo/feature' };
  const filesPanes = new Map<string, Pane>();
  if (options.filesPane) filesPanes.set(`p:${options.filesPane.workspaceRoot}`, options.filesPane);
  const calls: string[] = [];
  const setHidden = (pane: Pane, hidden: boolean) => {
    if (!!pane.hidden === hidden) return false;
    pane.hidden = hidden;
    return true;
  };
  const activateProjectWorktree = vi.fn(async () => {
    calls.push('activate');
    if (options.fallBackTo) project.selectedWorktreePath = options.fallBackTo;
    await options.activation;
    return options.activate !== false;
  });
  const hideThread = vi.fn((id: string) => {
    calls.push(`hide ${id}`);
    return setHidden(threads.find((thread) => thread.id === id)!, true);
  });
  const hideFilesPane = vi.fn((pane: Pane) => {
    calls.push(`hide ${pane.id}`);
    return setHidden(pane, true);
  });
  const reopenFilesPane = vi.fn((pane: Pane) => {
    calls.push(`show ${pane.id}`);
    return setHidden(pane, false);
  });
  // The real reopenThreads walks the branch's hidden, non-closing threads.
  const reopenThreads = vi.fn((projectId: string, worktreePath: string) => {
    let reopened = 0;
    for (const thread of threads) {
      if (thread.projectId === projectId && thread.worktreePath === worktreePath &&
          thread.hidden && !thread.closing) {
        calls.push(`show ${thread.id}`);
        thread.hidden = false;
        reopened += 1;
      }
    }
    return reopened;
  });
  const state = { threads, activeThreadId: null as string | null };
  const api = Function(
    'state', 'filesPanes', 'paneTogglesInFlight', 'filesPaneKey', 'activeWorkspaceRoot', 'activateProjectWorktree',
    'hideThread', 'hideFilesPane', 'reopenThreads', 'reopenFilesPane', 'focusThread',
    `"use strict";
    ${functionSource('projectBranchPanes')}
    ${functionSource('projectPaneCounts')}
    ${functionSource('toggleProjectPanes')}
    ${functionSource('toggleProjectBranchPanes')}
    return { projectPaneCounts: projectPaneCounts, toggleProjectPanes: toggleProjectPanes };`,
  )(
    state,
    filesPanes,
    new Set(),
    (projectId: string, root: string) => `${projectId}:${root}`,
    (candidate: typeof project) => candidate.selectedWorktreePath,
    activateProjectWorktree,
    hideThread,
    hideFilesPane,
    reopenThreads,
    reopenFilesPane,
    vi.fn(async () => true),
  ) as {
    projectPaneCounts: (project: unknown) => { hidden: number; shown: number };
    toggleProjectPanes: (project: unknown) => Promise<number>;
  };
  return { api, project, calls, activateProjectWorktree, hideThread };
}

describe('project row Show / Hide panes', () => {
  it('counts only the panes on the branch the project shows, ignoring closing ones', () => {
    const { api, project } = harness([
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'b', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
      { id: 'c', projectId: 'p', worktreePath: '/repo/feature', hidden: true, closing: true },
      { id: 'd', projectId: 'p', worktreePath: '/repo', hidden: true },
      { id: 'e', projectId: 'other', worktreePath: '/repo/feature', hidden: true },
    ]);
    expect(api.projectPaneCounts(project)).toEqual({ hidden: 1, shown: 1 });
  });

  it('counts the branch Files pane once one has been opened, and no other branch\'s', () => {
    const { api, project } = harness(
      [{ id: 'a', projectId: 'p', worktreePath: '/repo/feature' }],
      { filesPane: { id: 'files-1', kind: 'files', projectId: 'p', workspaceRoot: '/repo/feature', hidden: true } },
    );
    expect(api.projectPaneCounts(project)).toEqual({ hidden: 1, shown: 1 });
    const other = harness([], {
      filesPane: { id: 'files-2', kind: 'files', projectId: 'p', workspaceRoot: '/repo', hidden: true },
    });
    expect(other.api.projectPaneCounts(other.project)).toEqual({ hidden: 0, shown: 0 });
  });

  it('brings the project forward, then shows exactly the panes it counted', async () => {
    const { api, project, calls, hideThread } = harness(
      [
        { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
        { id: 'b', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
        { id: 'c', projectId: 'p', worktreePath: '/repo/feature', hidden: true, closing: true },
      ],
      { filesPane: { id: 'files-1', kind: 'files', projectId: 'p', workspaceRoot: '/repo/feature', hidden: true } },
    );
    const label = api.projectPaneCounts(project).hidden;
    await expect(api.toggleProjectPanes(project)).resolves.toBe(label);
    expect(calls).toEqual(['activate', 'show b', 'show files-1']);
    expect(hideThread).not.toHaveBeenCalled();
  });

  it('brings the project forward, then hides every pane on the shown branch and nothing else', async () => {
    const threads: Pane[] = [
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'b', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'c', projectId: 'p', worktreePath: '/repo/feature', closing: true },
      { id: 'd', projectId: 'p', worktreePath: '/repo' },
      { id: 'e', projectId: 'other', worktreePath: '/repo/feature' },
    ];
    const { api, project, calls } = harness(threads, {
      filesPane: { id: 'files-1', kind: 'files', projectId: 'p', workspaceRoot: '/repo/feature' },
    });
    await expect(api.toggleProjectPanes(project)).resolves.toBe(3);
    expect(calls).toEqual(['activate', 'hide a', 'hide b', 'hide files-1']);
    expect(api.projectPaneCounts(project)).toEqual({ hidden: 3, shown: 0 });
  });

  it('changes nothing when the project cannot be brought forward', async () => {
    const { api, project, calls } = harness(
      [{ id: 'a', projectId: 'p', worktreePath: '/repo/feature' }],
      { activate: false },
    );
    await expect(api.toggleProjectPanes(project)).resolves.toBe(0);
    expect(calls).toEqual(['activate']);
  });

  it('does nothing if bringing the project forward lands on another branch', async () => {
    const { api, project, calls } = harness(
      [
        { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
        { id: 'm', projectId: 'p', worktreePath: '/repo' },
      ],
      { fallBackTo: '/repo' },
    );
    await expect(api.toggleProjectPanes(project)).resolves.toBe(0);
    expect(calls).toEqual(['activate']);
  });

  it('ignores a second press while the first is still running', async () => {
    let finish!: () => void;
    const activation = new Promise<void>((resolve) => { finish = resolve; });
    const { api, project, calls } = harness(
      [{ id: 'a', projectId: 'p', worktreePath: '/repo/feature' }],
      { activation },
    );
    const first = api.toggleProjectPanes(project);
    await expect(api.toggleProjectPanes(project)).resolves.toBe(0);
    finish();
    await expect(first).resolves.toBe(1);
    expect(calls).toEqual(['activate', 'hide a']);
    // Once it finishes, the next press works again.
    await expect(api.toggleProjectPanes(project)).resolves.toBe(1);
    expect(calls).toEqual(['activate', 'hide a', 'activate', 'show a']);
  });
});
