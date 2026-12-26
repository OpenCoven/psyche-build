import { describe, expect, it, vi } from 'vitest';
import {
  functionSource,
  compileFunction,
  spawnPtyRuntimeDeps,
  gitProject,
  openPickedFolderSource,
} from './fixtures.js';

describe('native Coven launch routing', () => {
  it('coalesces concurrent explicit ensures through one animation-frame launch', async () => {
    const project = { id: 'project', root: '/repo', selectedWorktreePath: '/repo/wt' };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [] as Array<Record<string, unknown>>,
    };
    const frames: Array<() => void> = [];
    let creates = 0;
    const spawnCovenThread = compileFunction<(value: typeof project, path?: string) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnCovenThread'),
      {
        state,
        activeProject: () => project,
        selectedWorktree: () => ({ path: project.selectedWorktreePath }),
        setStatus: () => undefined,
        showTerminalView: async () => true,
        requestAnimationFrame: (callback: () => void) => { frames.push(callback); },
        covenCliLaunch: (_value: typeof project, path: string) => ({
          command: '/bin/coven',
          args: [],
          cwd: path,
          launchKind: 'coven-code',
        }),
        createThread: (options: Record<string, unknown>) => {
          creates += 1;
          return options;
        },
      },
    );
    const covenEnsureFlights = new Map<string, Promise<Record<string, unknown> | null>>();
    const ensureProjectCoven = compileFunction<(value: typeof project) => Promise<Record<string, unknown> | null>>(
      functionSource('ensureProjectCoven'),
      {
        selectedWorktree: () => ({ path: project.selectedWorktreePath }),
        state,
        focusThread: async () => undefined,
        spawnCovenThread,
        covenEnsureFlights,
      },
    );

    const first = ensureProjectCoven(project);
    const second = ensureProjectCoven(project);
    expect(first).toBe(second);
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    frames[0]();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(secondResult);
    expect(creates).toBe(1);
    expect(covenEnsureFlights.size).toBe(0);
  });

  it('cleans a rejected explicit ensure so the user can retry', async () => {
    const project = { id: 'project', root: '/repo' };
    const covenEnsureFlights = new Map<string, Promise<unknown>>();
    let attempts = 0;
    const ensureProjectCoven = compileFunction<(value: typeof project) => Promise<unknown>>(
      functionSource('ensureProjectCoven'),
      {
        selectedWorktree: () => ({ path: '/repo/wt' }),
        state: { threads: [] },
        focusThread: async () => undefined,
        spawnCovenThread: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('launch failed');
          return { id: 'retry' };
        },
        covenEnsureFlights,
      },
    );

    const rejected = ensureProjectCoven(project);
    expect(covenEnsureFlights.size).toBe(1);
    await expect(rejected).rejects.toThrow('launch failed');
    expect(covenEnsureFlights.size).toBe(0);
    await expect(ensureProjectCoven(project)).resolves.toEqual({ id: 'retry' });
    expect(attempts).toBe(2);
  });

  it('drops a launch when the active project changes during the frame wait', async () => {
    const project = { id: 'project', root: '/repo', selectedWorktreePath: '/repo/wt' };
    let active = project;
    let frame: (() => void) | null = null;
    let creates = 0;
    const spawnCovenThread = compileFunction<(value: typeof project) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnCovenThread'),
      {
        state: { env: { coven_path: '/bin/coven' } },
        activeProject: () => active,
        selectedWorktree: (value: typeof project) => ({ path: value.selectedWorktreePath }),
        setStatus: () => undefined,
        showTerminalView: async () => true,
        requestAnimationFrame: (callback: () => void) => { frame = callback; },
        covenCliLaunch: () => ({
          command: '/bin/coven',
          args: [],
          cwd: '/repo/wt',
          launchKind: 'coven-code',
        }),
        createThread: () => { creates += 1; return {}; },
      },
    );

    const pending = spawnCovenThread(project);
    await Promise.resolve();
    active = { id: 'other', root: '/other', selectedWorktreePath: '/other' };
    expect(frame).not.toBeNull();
    (frame as unknown as () => void)();
    await expect(pending).resolves.toBeNull();
    expect(creates).toBe(0);
  });

  it('drops a launch when the active project is rehydrated onto another worktree', async () => {
    const project = { id: 'project', root: '/repo', selectedWorktreePath: '/repo/one' };
    let active = project;
    let frame: (() => void) | null = null;
    let creates = 0;
    const spawnCovenThread = compileFunction<(value: typeof project) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnCovenThread'),
      {
        state: { env: { coven_path: '/bin/coven' } },
        activeProject: () => active,
        selectedWorktree: (value: typeof project) => ({ path: value.selectedWorktreePath }),
        setStatus: () => undefined,
        showTerminalView: async () => true,
        requestAnimationFrame: (callback: () => void) => { frame = callback; },
        covenCliLaunch: () => ({
          command: '/bin/coven',
          args: [],
          cwd: '/repo/one',
          launchKind: 'coven-code',
        }),
        createThread: () => { creates += 1; return {}; },
      },
    );

    const pending = spawnCovenThread(project);
    await Promise.resolve();
    active = { id: project.id, root: project.root, selectedWorktreePath: '/repo/two' };
    expect(frame).not.toBeNull();
    (frame as unknown as () => void)();
    await expect(pending).resolves.toBeNull();
    expect(creates).toBe(0);
  });

  it('drops a launch when the selected worktree changes during the frame wait', async () => {
    const project = { id: 'project', root: '/repo', selectedWorktreePath: '/repo/one' };
    let frame: (() => void) | null = null;
    let creates = 0;
    const spawnCovenThread = compileFunction<(value: typeof project) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnCovenThread'),
      {
        state: { env: { coven_path: '/bin/coven' } },
        activeProject: () => project,
        selectedWorktree: (value: typeof project) => ({ path: value.selectedWorktreePath }),
        setStatus: () => undefined,
        showTerminalView: async () => true,
        requestAnimationFrame: (callback: () => void) => { frame = callback; },
        covenCliLaunch: () => ({
          command: '/bin/coven',
          args: [],
          cwd: '/repo/one',
          launchKind: 'coven-code',
        }),
        createThread: () => { creates += 1; return {}; },
      },
    );

    const pending = spawnCovenThread(project);
    await Promise.resolve();
    project.selectedWorktreePath = '/repo/two';
    expect(frame).not.toBeNull();
    (frame as unknown as () => void)();
    await expect(pending).resolves.toBeNull();
    expect(creates).toBe(0);
  });

  it('requires native picker consent before adding the first fresh project', async () => {
    const project = { id: 'project', root: '/repo', name: 'repo' };
    let pickerLaunches = 0;
    const invocations: Array<[string, Record<string, unknown>]> = [];
    const additions: Array<[string, Record<string, unknown>]> = [];
    const state = { env: { home: '/home' }, projects: [] as typeof project[] };
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        invoke: async (command: string, args: Record<string, unknown>) => {
          invocations.push([command, args]);
          return gitProject('/repo');
        },
        addProject: async (root: string, options: Record<string, unknown>) => {
          additions.push([root, options]);
          state.projects.push(project);
          return project;
        },
        ensureProjectCoven: async () => { pickerLaunches += 1; return null; },
        setProjectStatus: () => { throw new Error('setProjectStatus should not be called'); },
        writeToActive: () => undefined,
      },
    );
    await openPickedFolder();
    expect(invocations).toEqual([
      ['native_project_open', { defaultPath: '/home' }],
    ]);
    expect(additions).toEqual([
      ['/repo', { nativeAuthorityReady: true, blockedByClosing: false }],
    ]);
    expect(pickerLaunches).toBe(0);
  });

  it('revokes a native-picked root when project admission is rejected', async () => {
    const state = {
      env: { home: '/home' },
      projects: [] as Array<{ root: string }>,
    };
    const invocations: Array<[string, Record<string, unknown>]> = [];
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        invoke: async (command: string, args: Record<string, unknown>) => {
          invocations.push([command, args]);
          if (command === 'native_project_open') return gitProject('/repo/rejected');
          return true;
        },
        addProject: async () => null,
        writeToActive: () => undefined,
      },
    );

    await openPickedFolder();

    expect(invocations).toEqual([
      ['native_project_open', { defaultPath: '/home' }],
      ['native_project_close', { root: '/repo/rejected' }],
    ]);
  });

  it('quarantines a native-picked root when rejected admission cannot revoke authority', async () => {
    const state = {
      env: { home: '/home' },
      projects: [] as Array<{ root: string }>,
    };
    const closingNativeProjectRoots = new Set<string>();
    const pendingNativeProjectRevocations = new Map<string, Record<string, unknown>>();
    const schedules: number[] = [];
    const quarantineNativeProjectRevocation = compileFunction<
      (project: { root: string; name: string }, error: unknown) => void
    >(functionSource('quarantineNativeProjectRevocation'), {
      closingNativeProjectRoots,
      pendingNativeProjectRevocations,
      schedulePendingNativeProjectRevocations: (delay: number) => {
        schedules.push(delay);
      },
    });
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        closingNativeProjectRoots,
        invoke: async (command: string) => {
          if (command === 'native_project_open') return gitProject('/repo/rejected');
          throw new Error('native bridge unavailable');
        },
        addProject: async () => null,
        quarantineNativeProjectRevocation,
        writeToActive: () => undefined,
      },
    );

    await openPickedFolder();

    expect(closingNativeProjectRoots).toEqual(new Set(['/repo/rejected']));
    expect(pendingNativeProjectRevocations.get('/repo/rejected')).toEqual({
      root: '/repo/rejected',
      name: '/repo/rejected',
      attempts: 3,
      lastError: 'Error: native bridge unavailable',
    });
    expect(schedules).toEqual([1000]);
  });

  it('does not revoke a native-picked root whose admission is blocked by teardown', async () => {
    const state = {
      env: { home: '/home' },
      projects: [] as Array<{ root: string }>,
    };
    const invocations: Array<[string, Record<string, unknown>]> = [];
    const closingNativeProjectRoots = new Set(['/repo/closing']);
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        invoke: async (command: string, args: Record<string, unknown>) => {
          invocations.push([command, args]);
          return gitProject('/repo/closing');
        },
        addProject: async (
          _root: string,
          operation: { blockedByClosing: boolean },
        ) => {
          operation.blockedByClosing = true;
          return null;
        },
        closingNativeProjectRoots,
        writeToActive: () => undefined,
      },
    );

    await openPickedFolder();

    expect(invocations).toEqual([
      ['native_project_open', { defaultPath: '/home' }],
    ]);
  });

  it('does not revoke an existing project when focusing it fails', async () => {
    const state = {
      env: { home: '/home' },
      projects: [{ id: 'existing', root: '/repo/existing' }],
    };
    const invocations: Array<[string, Record<string, unknown>]> = [];
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        invoke: async (command: string, args: Record<string, unknown>) => {
          invocations.push([command, args]);
          return gitProject('/repo/existing');
        },
        addProject: async () => null,
        writeToActive: () => undefined,
      },
    );

    await openPickedFolder();

    expect(invocations).toEqual([
      ['native_project_open', { defaultPath: '/home' }],
    ]);
  });

  it('does not launch Coven when activating a project without a visible pane', async () => {
    const project = { id: 'project', root: '/repo', name: 'repo' };
    const state = { activeProjectId: 'other', threads: [], activeThreadId: 'stale-thread' as string | null };
    let renderCalls = 0;
    let sidebarCalls = 0;
    let tabCalls = 0;
    let syncCalls = 0;
    let activationLaunches = 0;
    const setActiveProject = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('setActiveProject'),
      {
        state,
        guardActiveFileBoundary: async () => true,
        showTerminalView: async () => true,
        findProject: () => project,
        clearPassiveCovenPaneFocus: () => undefined,
        loadAgentSkills: () => undefined,
        activeWorkspaceRoot: () => '/repo',
        focusThread: async () => true,
        renderPaneWorkspace: () => { renderCalls += 1; },
        renderGitSurface: () => false,
        refreshSidebar: () => { sidebarCalls += 1; },
        refreshTabs: () => { tabCalls += 1; },
        syncProjectBrowser: () => { syncCalls += 1; },
        ensureProjectCoven: async () => { activationLaunches += 1; return null; },
        setStatus: () => { throw new Error('setStatus should not be called'); },
        saveWorkspaceSoon: () => undefined,
      },
    );
    await setActiveProject(project.id);
    expect(state.activeThreadId).toBeNull();
    expect(renderCalls).toBe(1);
    expect(sidebarCalls).toBe(1);
    expect(tabCalls).toBe(1);
    expect(syncCalls).toBe(2);
    expect(activationLaunches).toBe(0);
  });

  it('deduplicates only a visible live Coven CLI thread in the exact workspace', async () => {
    const project = { id: 'project', root: '/repo' };
    const running = {
      id: 'running', projectId: project.id, worktreePath: '/repo/wt',
      kind: 'coven-code', status: 'running', hidden: false, closing: false,
    };
    const starting = {
      id: 'starting', projectId: project.id, worktreePath: '/repo/wt',
      kind: 'coven-code', status: 'starting', hidden: false, closing: false,
    };
    const state = { threads: [
      { ...running, id: 'hidden', hidden: true },
      { ...running, id: 'failed', status: 'failed' },
      { ...running, id: 'exited', status: 'exited' },
      { ...running, id: 'closing', closing: true },
      { ...running, id: 'other', worktreePath: '/repo/other' },
      starting,
    ] };
    let focused = '';
    let spawned = 0;
    const spawnedThread = { ...running, id: 'spawned' };
    const ensureProjectCoven = compileFunction<(value: typeof project) => Promise<typeof running>>(
      functionSource('ensureProjectCoven'),
      {
        selectedWorktree: () => ({ path: '/repo/wt' }),
        state,
        focusThread: async (id: string) => { focused = id; },
        spawnCovenThread: async () => { spawned += 1; return spawnedThread; },
        covenEnsureFlights: new Map(),
      },
    );
    await expect(ensureProjectCoven(project)).resolves.toBe(starting);
    expect({ focused, spawned }).toEqual({ focused: 'starting', spawned: 0 });

    state.threads = state.threads.map((thread) => (
      thread.id === 'starting' ? running : thread
    ));
    await ensureProjectCoven(project);
    expect({ focused, spawned }).toEqual({ focused: 'running', spawned: 0 });

    state.threads = state.threads.filter((thread) => (
      thread.id !== 'starting' && thread.id !== 'running'
    ));
    await expect(ensureProjectCoven(project)).resolves.toBe(spawnedThread);
    expect(spawned).toBe(1);
  });

  it('retains one pane through fail, retry, exit, and retry lifecycle transitions', async () => {
    const project = { id: 'project' };
    const writes: string[] = [];
    const thread = {
      id: 'thread-1', projectId: project.id, worktreePath: '/repo', name: 'Coven CLI',
      launch: {
        command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: 'coven-code',
      },
      status: 'starting', spawning: true, closing: false, closeStarted: false,
      startInFlight: false, stopRequested: false, ptyStarted: false,
      term: { cols: 120, rows: 40, write: (value: string) => writes.push(value) },
    };
    const state = { threads: [thread], activeThreadId: thread.id };
    const pendingDataBuffers = new Map<string, Uint8Array[]>();
    const starts: Array<'fail' | 'run' | 'cleanup'> = ['fail', 'run', 'cleanup', 'run'];
    const invoke = async (command: string) => {
      if (command !== 'pty_start') return undefined;
      const outcome = starts.shift();
      if (outcome === 'fail') throw new Error('coven unavailable');
      if (outcome === 'cleanup') throw new Error("thread 'thread-1' cleanup in progress");
      return undefined;
    };
    const dependencies = {
      ...spawnPtyRuntimeDeps,
      invoke,
      isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
      pendingDataBuffers,
      syncThreadPaneMetadata: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      state,
      setProjectStatus: () => undefined,
      findProject: () => project,
      setStatus: () => undefined,
      stopThreadPty: () => Promise.resolve(false),
      refreshCovenSessions: () => Promise.resolve(),
    };
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('spawnPty'), dependencies,
    );
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('retryThread'), {
        findThread: () => thread,
        isLiveThread: dependencies.isLiveThread,
        spawnPty,
      },
    );
    const handlePtyExit = compileFunction<(payload: { thread_id: string }) => Promise<boolean>>(
      functionSource('handlePtyExit'), {
        clearThreadAttention: () => undefined,
        findThread: () => thread,
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => project,
      },
    );

    await expect(spawnPty(thread)).resolves.toBe(false);
    expect(thread.status).toBe('failed');
    expect(state.threads).toEqual([thread]);
    await expect(retryThread(thread.id)).resolves.toBe(true);
    expect(thread.status).toBe('running');
    const markPtyExited = vi.fn();
    (thread as typeof thread & {
      terminalController: { markPtyExited: () => void };
    }).terminalController.markPtyExited = markPtyExited;
    await expect(handlePtyExit({ thread_id: thread.id })).resolves.toBe(true);
    expect(markPtyExited).toHaveBeenCalledTimes(1);
    expect(thread.status).toBe('exited');
    expect(thread.startInFlight).toBe(false);
    await expect(retryThread(thread.id)).resolves.toBe(false);
    expect(thread.status).toBe('exited');
    expect(thread.ptyStarted).toBe(false);
    await expect(retryThread(thread.id)).resolves.toBe(true);
    expect(thread.status).toBe('running');
    expect(state.threads).toEqual([thread]);
    expect(writes.join('')).toContain('[pty_start error]');
    expect(writes.join('')).toContain('[process exited]');
  });
});
