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
  options: {
    filesPane?: Pane;
    activate?: boolean;
    fallBackTo?: string;
    activation?: Promise<void>;
    activeTab?: { created: boolean };
    roomFor?: number;
  } = {},
) {
  const project = { id: 'p', root: '/repo', selectedWorktreePath: '/repo/feature' };
  const filesPanes = new Map<string, Pane>();
  if (options.filesPane) filesPanes.set(`p:${options.filesPane.workspaceRoot}`, options.filesPane);
  const calls: string[] = [];
  let room = options.roomFor ?? Number.POSITIVE_INFINITY;
  const show = (pane: Pane) => {
    if (!pane.hidden || room <= 0) return false;
    room -= 1;
    calls.push(`show ${pane.id}`);
    pane.hidden = false;
    return true;
  };
  const activateProjectWorktree = vi.fn(async () => {
    calls.push('activate');
    if (options.fallBackTo) project.selectedWorktreePath = options.fallBackTo;
    await options.activation;
    return options.activate !== false;
  });
  const hideThread = vi.fn((id: string) => {
    const pane = threads.find((thread) => thread.id === id)!;
    if (pane.hidden) return false;
    calls.push(`hide ${id}`);
    pane.hidden = true;
    return true;
  });
  const openBlankBrowserTab = vi.fn(async () => {
    calls.push('open browser');
    threads.push({ id: 'web-new', kind: 'web', projectId: 'p', worktreePath: project.selectedWorktreePath });
    return { id: 'tab-1' };
  });
  const state = { threads, activeThreadId: null as string | null };
  const api = Function(
    'state', 'filesPanes', 'paneTogglesInFlight', 'filesPaneKey', 'activeWorkspaceRoot', 'activateProjectWorktree',
    'hideThread', 'reopenThread', 'reopenFilesPane', 'focusThread', 'browserPaneIsClosing', 'openBlankBrowserTab',
    'browserStartTab', 'restoreDormantBrowserTab',
    `"use strict";
    ${functionSource('findBrowserPane')}
    ${functionSource('hiddenProjectPanes')}
    ${functionSource('projectBrowserIsOpen')}
    ${functionSource('runProjectPaneAction')}
    ${functionSource('showHiddenProjectPanes')}
    ${functionSource('toggleProjectBrowser')}
    return { hiddenProjectPanes, projectBrowserIsOpen, showHiddenProjectPanes, toggleProjectBrowser };`,
  )(
    state,
    filesPanes,
    new Set(),
    (projectId: string, root: string) => `${projectId}:${root}`,
    (candidate: typeof project) => candidate.selectedWorktreePath,
    activateProjectWorktree,
    hideThread,
    (id: string) => show(threads.find((thread) => thread.id === id)!),
    show,
    vi.fn(async (id: string) => { calls.push(`focus ${id}`); return true; }),
    (pane: Pane | null) => !!pane?.closing,
    openBlankBrowserTab,
    () => options.activeTab ?? null,
    async () => { calls.push('restore tab'); return true; },
  ) as {
    hiddenProjectPanes: (project: unknown) => Pane[];
    projectBrowserIsOpen: (project: unknown) => boolean;
    showHiddenProjectPanes: (project: unknown) => Promise<boolean>;
    toggleProjectBrowser: (project: unknown) => Promise<boolean>;
  };
  const hiddenIds = () => api.hiddenProjectPanes(project).map((pane) => pane.id);
  return { api, project, calls, hiddenIds, hideThread };
}

describe('project row Show indicator', () => {
  it('counts only hidden panes on the branch the project shows, ignoring closing ones', () => {
    const { hiddenIds } = harness([
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'b', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
      { id: 'c', projectId: 'p', worktreePath: '/repo/feature', hidden: true, closing: true },
      { id: 'd', projectId: 'p', worktreePath: '/repo', hidden: true },
      { id: 'e', projectId: 'other', worktreePath: '/repo/feature', hidden: true },
    ]);
    expect(hiddenIds()).toEqual(['b']);
  });

  it('counts a hidden Files pane on that branch, and no other branch\'s', () => {
    const files = (workspaceRoot: string, hidden: boolean) => harness([], {
      filesPane: { id: 'files-1', kind: 'files', projectId: 'p', workspaceRoot, hidden },
    }).hiddenIds();
    expect(files('/repo/feature', true)).toEqual(['files-1']);
    expect(files('/repo/feature', false)).toEqual([]);
    expect(files('/repo', true)).toEqual([]);
  });

  it('leaves the browser pane to its own toggle', async () => {
    const { api, project, calls, hiddenIds } = harness([
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
      { id: 'web', kind: 'web', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
    ]);
    expect(hiddenIds()).toEqual(['a']);
    await api.showHiddenProjectPanes(project);
    expect(calls).toEqual(['activate', 'show a']);
    expect(api.projectBrowserIsOpen(project)).toBe(false);
  });

  it('brings the project forward, then shows exactly the panes it counted', async () => {
    const { api, project, calls, hiddenIds } = harness(
      [
        { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
        { id: 'b', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
        { id: 'c', projectId: 'p', worktreePath: '/repo/feature', hidden: true, closing: true },
      ],
      { filesPane: { id: 'files-1', kind: 'files', projectId: 'p', workspaceRoot: '/repo/feature', hidden: true } },
    );
    expect(hiddenIds()).toEqual(['b', 'files-1']);
    await expect(api.showHiddenProjectPanes(project)).resolves.toBe(true);
    expect(calls).toEqual(['activate', 'show b', 'show files-1']);
    expect(hiddenIds()).toEqual([]);
  });

  it('never hides anything, even when nothing is hidden', async () => {
    const { api, project, hideThread } = harness([
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
    ]);
    await expect(api.showHiddenProjectPanes(project)).resolves.toBe(false);
    expect(hideThread).not.toHaveBeenCalled();
  });

  it('keeps counting the panes there was no room for', async () => {
    const { api, project, hiddenIds } = harness([
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
      { id: 'b', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
    ], { roomFor: 1 });
    await expect(api.showHiddenProjectPanes(project)).resolves.toBe(true);
    expect(hiddenIds()).toEqual(['b']);
  });
});

describe('project row browser toggle', () => {
  it('opens a browser when the branch has none', async () => {
    const { api, project, calls } = harness([
      { id: 'other', kind: 'web', projectId: 'p', worktreePath: '/repo' },
    ]);
    expect(api.projectBrowserIsOpen(project)).toBe(false);
    await expect(api.toggleProjectBrowser(project)).resolves.toBe(true);
    expect(calls).toEqual(['activate', 'open browser']);
    expect(api.projectBrowserIsOpen(project)).toBe(true);
  });

  it('puts an open browser away without closing it, and brings the same one back', async () => {
    const { api, project, calls } = harness(
      [{ id: 'web', kind: 'web', projectId: 'p', worktreePath: '/repo/feature' }],
      { activeTab: { created: true } },
    );
    expect(api.projectBrowserIsOpen(project)).toBe(true);
    await expect(api.toggleProjectBrowser(project)).resolves.toBe(true);
    expect(api.projectBrowserIsOpen(project)).toBe(false);
    await expect(api.toggleProjectBrowser(project)).resolves.toBe(true);
    expect(calls).toEqual(['activate', 'hide web', 'activate', 'show web', 'focus web']);
  });

  it('reloads a tab whose page was never recreated when it brings the browser back', async () => {
    const { api, project, calls } = harness(
      [{ id: 'web', kind: 'web', projectId: 'p', worktreePath: '/repo/feature', hidden: true }],
      { activeTab: { created: false } },
    );
    await api.toggleProjectBrowser(project);
    expect(calls).toEqual(['activate', 'show web', 'focus web', 'restore tab']);
  });

  it('leaves a browser that is closing alone', async () => {
    const { api, project, calls } = harness([
      { id: 'web', kind: 'web', projectId: 'p', worktreePath: '/repo/feature', closing: true },
    ]);
    expect(api.projectBrowserIsOpen(project)).toBe(false);
    await expect(api.toggleProjectBrowser(project)).resolves.toBe(false);
    expect(calls).toEqual(['activate']);
  });

  it('stays hidden when the canvas has no room for it', async () => {
    const { api, project, calls } = harness(
      [{ id: 'web', kind: 'web', projectId: 'p', worktreePath: '/repo/feature', hidden: true }],
      { roomFor: 0 },
    );
    await expect(api.toggleProjectBrowser(project)).resolves.toBe(false);
    expect(calls).toEqual(['activate']);
    expect(api.projectBrowserIsOpen(project)).toBe(false);
  });
});

describe('project row pane actions', () => {
  const panes = (): Pane[] => [
    { id: 'a', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
    { id: 'web', kind: 'web', projectId: 'p', worktreePath: '/repo/feature' },
    { id: 'm', projectId: 'p', worktreePath: '/repo', hidden: true },
  ];

  it.each(['showHiddenProjectPanes', 'toggleProjectBrowser'] as const)(
    '%s changes nothing when the project cannot be brought forward, or lands on another branch',
    async (action) => {
      for (const options of [{ activate: false }, { fallBackTo: '/repo' }]) {
        const { api, project, calls } = harness(panes(), options);
        await expect(api[action](project)).resolves.toBe(false);
        expect(calls).toEqual(['activate']);
      }
    },
  );

  it('ignores a second press on the row while the first is still running', async () => {
    let finish!: () => void;
    const activation = new Promise<void>((resolve) => { finish = resolve; });
    const { api, project, calls } = harness(panes(), { activation });
    const first = api.toggleProjectBrowser(project);
    await expect(api.toggleProjectBrowser(project)).resolves.toBe(false);
    await expect(api.showHiddenProjectPanes(project)).resolves.toBe(false);
    finish();
    await expect(first).resolves.toBe(true);
    expect(calls).toEqual(['activate', 'hide web']);
    // Once it finishes, the next press works again.
    await expect(api.showHiddenProjectPanes(project)).resolves.toBe(true);
    expect(calls).toEqual(['activate', 'hide web', 'activate', 'show a']);
  });
});
