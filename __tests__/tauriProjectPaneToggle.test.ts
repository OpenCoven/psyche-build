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

type Thread = { id: string; projectId: string; worktreePath: string; hidden?: boolean; closing?: boolean };

function harness(threads: Thread[]) {
  const project = { id: 'p', root: '/repo', selectedWorktreePath: '/repo/feature' };
  const hideThread = vi.fn((id: string) => {
    const thread = threads.find((candidate) => candidate.id === id)!;
    if (thread.hidden) return false;
    thread.hidden = true;
    return true;
  });
  const reopenThreadsForWorkspace = vi.fn(async () => 2);
  const api = Function(
    'state', 'activeWorkspaceRoot', 'hideThread', 'reopenThreadsForWorkspace',
    `"use strict";
    ${functionSource('projectPaneCounts')}
    ${functionSource('toggleProjectPanes')}
    return { projectPaneCounts: projectPaneCounts, toggleProjectPanes: toggleProjectPanes };`,
  )(
    { threads },
    (candidate: typeof project) => candidate.selectedWorktreePath,
    hideThread,
    reopenThreadsForWorkspace,
  ) as {
    projectPaneCounts: (project: unknown) => { hidden: number; shown: number };
    toggleProjectPanes: (project: unknown) => Promise<number>;
  };
  return { api, project, hideThread, reopenThreadsForWorkspace };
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

  it('shows hidden panes through the branch-aware reopen path before hiding anything', async () => {
    const { api, project, hideThread, reopenThreadsForWorkspace } = harness([
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'b', projectId: 'p', worktreePath: '/repo/feature', hidden: true },
    ]);
    await expect(api.toggleProjectPanes(project)).resolves.toBe(2);
    expect(reopenThreadsForWorkspace).toHaveBeenCalledWith(project, '/repo/feature');
    expect(hideThread).not.toHaveBeenCalled();
  });

  it('hides every pane on the shown branch once none are hidden, and nothing else', async () => {
    const threads: Thread[] = [
      { id: 'a', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'b', projectId: 'p', worktreePath: '/repo/feature' },
      { id: 'c', projectId: 'p', worktreePath: '/repo/feature', closing: true },
      { id: 'd', projectId: 'p', worktreePath: '/repo' },
      { id: 'e', projectId: 'other', worktreePath: '/repo/feature' },
    ];
    const { api, project, hideThread, reopenThreadsForWorkspace } = harness(threads);
    await expect(api.toggleProjectPanes(project)).resolves.toBe(2);
    expect(hideThread.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(reopenThreadsForWorkspace).not.toHaveBeenCalled();
    expect(api.projectPaneCounts(project)).toEqual({ hidden: 2, shown: 0 });
  });
});
