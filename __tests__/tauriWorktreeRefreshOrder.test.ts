import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const mainJs = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');

function functionSource(name: string): string {
  const start = mainJs.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`missing function ${name}`);
  let depth = 0;
  for (let index = mainJs.indexOf('{', start); index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}' && --depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('desktop worktree refresh ordering', () => {
  // git_worktrees runs on a worker thread, so replies can arrive out of order.
  it('keeps the newest reply when an older refresh of the same project answers last', async () => {
    const replies = [deferred<unknown[]>(), deferred<unknown[]>()];
    const invoke = vi.fn(() => replies[invoke.mock.calls.length - 1]!.promise);
    const refreshSidebar = vi.fn();
    const refresh = Function(
      'state', 'invoke', 'activeWorkspaceRoot', 'suspendGitRequests', 'mergeWorktreePresentationState',
      'selectedWorktree', 'assignSelectedWorktreePath', 'refreshSidebar', 'saveWorkspaceSoon',
      'refreshStatusController', 'refreshCovenSessions',
      `"use strict"; var worktreeRefreshGenerations = new Map(); ${functionSource('refreshProjectWorktrees')}; return refreshProjectWorktrees;`,
    )(
      { activeProjectId: 'p', env: {} }, invoke, () => '/repo', vi.fn(),
      (_project: unknown, discovered: unknown[]) => discovered,
      (project: { worktrees: Array<{ path: string }> }) => project.worktrees[0],
      vi.fn(), refreshSidebar, vi.fn(), vi.fn(), vi.fn(),
    ) as (project: Record<string, unknown>) => Promise<unknown>;

    const project: Record<string, unknown> = { id: 'p', root: '/repo', worktrees: [] };
    const older = refresh(project);
    const newer = refresh(project);
    replies[1]!.resolve([{ path: '/repo', branch: 'new' }]);
    await newer;
    replies[0]!.resolve([{ path: '/repo', branch: 'old' }]);
    await older;

    expect(project.worktrees).toEqual([{ path: '/repo', branch: 'new' }]);
    expect(refreshSidebar).toHaveBeenCalledOnce();
  });

  it('lets a stale failure pause saving but not replace the newer worktrees', async () => {
    const replies = [deferred<unknown[]>(), deferred<unknown[]>()];
    const invoke = vi.fn(() => replies[invoke.mock.calls.length - 1]!.promise);
    const state = { activeProjectId: 'p', env: {}, workspaceRestorePending: true, workspaceNotRestored: false };
    const refresh = Function(
      'state', 'invoke', 'activeWorkspaceRoot', 'suspendGitRequests', 'mergeWorktreePresentationState',
      'selectedWorktree', 'assignSelectedWorktreePath', 'refreshSidebar', 'saveWorkspaceSoon',
      'refreshStatusController', 'refreshCovenSessions',
      `"use strict"; var worktreeRefreshGenerations = new Map(); ${functionSource('refreshProjectWorktrees')}; return refreshProjectWorktrees;`,
    )(
      state, invoke, () => '/repo/linked', vi.fn(),
      (_project: unknown, discovered: unknown[]) => discovered,
      (project: { worktrees: Array<{ path: string }> }) => project.worktrees[1],
      vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(),
    ) as (project: Record<string, unknown>) => Promise<unknown>;

    const linked = [{ path: '/repo' }, { path: '/repo/linked' }];
    const project: Record<string, unknown> = {
      id: 'p', root: '/repo', selectedWorktreePath: '/repo/linked', worktrees: linked,
    };
    const older = refresh(project);
    const newer = refresh(project);
    replies[1]!.resolve(linked);
    await newer;
    replies[0]!.reject(new Error('transient git failure'));
    await older;

    // Pausing saves is fail-closed, so the stale failure may still do it...
    expect(state.workspaceNotRestored).toBe(true);
    // ...but it must not reset the newer list to the bare project root.
    expect(project.worktrees).toEqual(linked);
  });
});
