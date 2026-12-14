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

  describe('when restore asks for the list before the dirty flags (#649)', () => {
    type Worktree = { path: string; dirty?: boolean; missing?: boolean };
    type Project = { id: string; root: string; worktrees: Worktree[]; selectedWorktreePath?: string };

    function setup() {
      const replies: Array<ReturnType<typeof deferred<Worktree[]>>> = [];
      const invoke = vi.fn(() => {
        const reply = deferred<Worktree[]>();
        replies.push(reply);
        return reply.promise;
      });
      const refreshSidebar = vi.fn();
      const project: Project = { id: 'p', root: '/repo', worktrees: [] };
      const state = {
        activeProjectId: 'p', env: {}, workspaceRestorePending: true, workspaceNotRestored: false,
        projects: [project] as Project[],
      };
      const refresh = Function(
        'state', 'invoke', 'activeWorkspaceRoot', 'suspendGitRequests', 'mergeWorktreePresentationState',
        'selectedWorktree', 'assignSelectedWorktreePath', 'refreshSidebar', 'saveWorkspaceSoon',
        'refreshStatusController', 'refreshCovenSessions',
        `"use strict"; var worktreeRefreshGenerations = new Map(); var WORKTREE_STATUS_RETRY_MS = 15000;
         ${functionSource('refreshProjectWorktrees')}; return refreshProjectWorktrees;`,
      )(
        state, invoke, () => '/repo', vi.fn(),
        (_project: unknown, discovered: Worktree[]) => discovered.map((worktree) => ({ ...worktree })),
        (project: Project) => project.worktrees[0],
        vi.fn(), refreshSidebar, vi.fn(), vi.fn(), vi.fn(),
      ) as (project: Project, options?: { deferStatus?: boolean }) => Promise<Worktree[]>;
      return { invoke, replies, refresh, refreshSidebar, state, project };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const listed: Worktree[] = [
      { path: '/repo', dirty: false, missing: false },
      { path: '/repo/linked', dirty: false, missing: false },
    ];

    it('resolves with the list while the dirty check is still running, then fills in its flags', async () => {
      const { invoke, replies, refresh, refreshSidebar, project } = setup();

      const restore = refresh(project, { deferStatus: true });
      expect(invoke).toHaveBeenLastCalledWith('git_worktrees', { root: '/repo', status: false });
      replies[0]!.resolve(listed);
      await expect(restore).resolves.toEqual(listed);

      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenLastCalledWith('git_worktrees', { root: '/repo' });
      const restoredList = project.worktrees;
      replies[1]!.resolve([
        { path: '/repo', dirty: false, missing: false },
        { path: '/repo/linked', dirty: true, missing: true },
        { path: '/repo/added-meanwhile', dirty: true, missing: false },
      ]);
      await settle();

      // Only the flags change: restore placed panes against this very list.
      expect(project.worktrees).toBe(restoredList);
      expect(project.worktrees).toEqual([
        { path: '/repo', dirty: false, missing: false },
        { path: '/repo/linked', dirty: true, missing: true },
      ]);
      expect(refreshSidebar).toHaveBeenCalledTimes(2);
    });

    it('drops dirty flags that answer after a newer refresh began', async () => {
      const { replies, refresh, refreshSidebar, project } = setup();

      const restore = refresh(project, { deferStatus: true });
      replies[0]!.resolve(listed);
      await restore;
      const newer = refresh(project);
      replies[2]!.resolve([
        { path: '/repo', dirty: false, missing: false },
        { path: '/repo/linked', dirty: false, missing: false },
      ]);
      await newer;
      replies[1]!.resolve([
        { path: '/repo', dirty: true, missing: false },
        { path: '/repo/linked', dirty: true, missing: false },
      ]);
      await settle();

      expect(project.worktrees.map((worktree) => worktree.dirty)).toEqual([false, false]);
      expect(refreshSidebar).toHaveBeenCalledTimes(2);
    });

    it('keeps the list and the restore state when the dirty check fails, and tries once more', async () => {
      vi.useFakeTimers();
      try {
        const { invoke, replies, refresh, refreshSidebar, state, project } = setup();

        const restore = refresh(project, { deferStatus: true });
        replies[0]!.resolve(listed);
        await restore;
        replies[1]!.reject(new Error('status check failed'));
        await vi.advanceTimersByTimeAsync(0);

        expect(project.worktrees).toEqual(listed);
        expect(state.workspaceNotRestored).toBe(false);
        expect(refreshSidebar).toHaveBeenCalledOnce();
        expect(invoke).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(15000);
        expect(invoke).toHaveBeenCalledTimes(3);
        expect(invoke).toHaveBeenLastCalledWith('git_worktrees', { root: '/repo' });
        replies[2]!.reject(new Error('status check failed again'));
        await vi.advanceTimersByTimeAsync(60000);

        expect(invoke).toHaveBeenCalledTimes(3);
        expect(project.worktrees).toEqual(listed);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry a failed dirty check once a newer refresh has begun', async () => {
      vi.useFakeTimers();
      try {
        const { invoke, replies, refresh, project } = setup();

        const restore = refresh(project, { deferStatus: true });
        replies[0]!.resolve(listed);
        await restore;
        const newer = refresh(project);
        replies[1]!.reject(new Error('status check failed'));
        replies[2]!.resolve(listed);
        await newer;
        await vi.advanceTimersByTimeAsync(60000);

        expect(invoke).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('contains a drawing error in the flag merge without checking again', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers();
      try {
        const { invoke, replies, refresh, refreshSidebar, project } = setup();
        const restore = refresh(project, { deferStatus: true });
        replies[0]!.resolve(listed);
        await restore;
        refreshSidebar.mockImplementation(() => { throw new Error('render failed'); });
        replies[1]!.resolve([
          { path: '/repo', dirty: false, missing: false },
          { path: '/repo/linked', dirty: true, missing: false },
        ]);
        await vi.advanceTimersByTimeAsync(60000);

        expect(project.worktrees[1]!.dirty).toBe(true);
        expect(warn).toHaveBeenCalledOnce();
        expect(invoke).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }
    });

    it('starts no check for a project closed while its dirty check was failing', async () => {
      vi.useFakeTimers();
      try {
        const { invoke, replies, refresh, state, project } = setup();
        const restore = refresh(project, { deferStatus: true });
        replies[0]!.resolve(listed);
        await restore;
        state.projects = [];
        replies[1]!.reject(new Error('status check failed'));
        await vi.advanceTimersByTimeAsync(60000);

        expect(invoke).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores dirty flags that arrive after the project was closed', async () => {
      const { replies, refresh, refreshSidebar, state, project } = setup();
      const restore = refresh(project, { deferStatus: true });
      replies[0]!.resolve(listed);
      await restore;
      state.projects = [];
      replies[1]!.resolve([
        { path: '/repo', dirty: true, missing: false },
        { path: '/repo/linked', dirty: true, missing: false },
      ]);
      await settle();

      expect(project.worktrees.map((worktree) => worktree.dirty)).toEqual([false, false]);
      expect(refreshSidebar).toHaveBeenCalledOnce();
    });

    it('is what boot asks for, and the only caller that defers', () => {
      const boot = functionSource('boot');
      expect(boot).toContain('refreshProjectWorktrees(savedProject, { deferStatus: true })');
      expect(mainJs.match(/deferStatus: true/g)).toHaveLength(1);
    });
  });
});
