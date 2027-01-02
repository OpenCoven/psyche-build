import { describe, expect, it } from 'vitest';
import { createDeferred as deferred } from '../utils/deferred.js';
import {
  COVEN_SESSION_ID,
  functionSource,
  compileFunction,
  spawnPtyRuntimeDeps,
} from './fixtures.js';

describe('native Coven launch routing', () => {
  it('builds a bare Coven CLI descriptor scoped to the project and selected worktree', () => {
    const state = { env: { coven_path: '/opt/homebrew/bin/coven' } };
    const project = { root: '/repo', selectedWorktreePath: '/repo/.worktrees/feature' };
    const covenCliLaunch = compileFunction<(
      value: typeof project,
      worktreePath?: string,
    ) => Record<string, unknown>>(
      functionSource('covenCliLaunch'),
      {
        state,
        selectedWorktree: () => { throw new Error('explicit worktree path should win'); },
      },
    );

    expect(covenCliLaunch(project, project.selectedWorktreePath)).toEqual({
      command: '/opt/homebrew/bin/coven',
      args: [],
      env: {},
      projectRoot: '/repo',
      cwd: '/repo/.worktrees/feature',
      kind: 'coven-code',
      launchKind: 'coven-code',
    });
  });

  it('duplicates Coven CLI threads with the canonical bare launch', () => {
    const project = { id: 'project', root: '/repo' };
    const originalLaunch = {
      command: '/bin/coven',
      args: [],
      env: {},
      projectRoot: '/repo',
      cwd: '/repo/wt',
      kind: 'coven-code',
      launchKind: 'coven-code',
    };
    const covenCliLaunch = compileFunction<(
      value: { root: string },
      path: string,
    ) => Record<string, unknown> | null>(
      functionSource('covenCliLaunch'),
      {
        selectedWorktree: () => { throw new Error('expected explicit worktree path'); },
        state: { env: { coven_path: '/bin/coven' } },
      },
    );
    let created: Record<string, any> | null = null;
    const duplicateThread = compileFunction<(
      value: Record<string, any>,
    ) => Record<string, any> | null>(
      functionSource('duplicateThread'),
      {
        threadIsToolPane: () => false,
        findProject: () => project,
        covenCliLaunch,
        createThread: (options: Record<string, any>) => {
          created = options;
          return options;
        },
      },
    );

    const duplicate = duplicateThread({
      id: 'thread-1',
      projectId: project.id,
      name: 'Coven CLI',
      kind: 'coven-code',
      worktreePath: '/repo/wt',
      status: 'running',
      launch: originalLaunch,
    });

    expect(created).toMatchObject({
      project,
      name: 'Coven CLI copy',
      kind: 'coven-code',
      worktreePath: '/repo/wt',
    });
    expect(duplicate?.launch).toEqual({
      command: '/bin/coven',
      args: [],
      env: {},
      projectRoot: '/repo',
      cwd: '/repo/wt',
      kind: 'coven-code',
      launchKind: 'coven-code',
    });
    expect(originalLaunch).toEqual({
      command: '/bin/coven',
      args: [],
      env: {},
      projectRoot: '/repo',
      cwd: '/repo/wt',
      kind: 'coven-code',
      launchKind: 'coven-code',
    });
  });

  it('serializes bare Coven CLI native session requests without a Coven session id', () => {
    const nativeSessionRequest = compileFunction<(
      thread: Record<string, any>,
    ) => Record<string, unknown>>(functionSource('nativeSessionRequest'), {});

    const codeRequest = nativeSessionRequest({
      id: 'code-thread',
      launch: {
        projectRoot: '/repo',
        cwd: '/repo/wt',
        launchKind: 'coven-code',
        covenSessionId: 'stale-session-id',
      },
    });
    expect(codeRequest).toEqual({
      id: 'code-thread',
      projectRoot: '/repo',
      cwd: '/repo/wt',
      launchKind: 'coven-code',
    });
    expect(codeRequest).not.toHaveProperty('covenSessionId');

    expect(nativeSessionRequest({
      id: 'attach-thread',
      launch: {
        projectRoot: '/repo',
        cwd: '/repo/wt',
        launchKind: 'coven-attach',
        covenSessionId: 'remote-session',
      },
    })).toEqual({
      id: 'attach-thread',
      projectRoot: '/repo',
      cwd: '/repo/wt',
      launchKind: 'coven-attach',
      covenSessionId: 'remote-session',
    });
  });

  it('rejects duplicate requests for non-PTY tool panes', () => {
    let creates = 0;
    const duplicateThread = compileFunction<(
      value: Record<string, unknown>,
    ) => Record<string, unknown> | null>(
      functionSource('duplicateThread'),
      {
        threadIsToolPane: (thread: Record<string, unknown>) =>
          thread.kind === 'git' || thread.kind === 'web',
        findProject: () => ({ id: 'project' }),
        covenCliLaunch: () => null,
        createThread: () => { creates += 1; return {}; },
      },
    );

    expect(duplicateThread({ kind: 'git', status: 'running' })).toBeNull();
    expect(duplicateThread({ kind: 'web', status: 'running' })).toBeNull();
    expect(creates).toBe(0);
  });

  it('does not relabel an attached Coven session as Psyche-owned', async () => {
    const project = { id: 'project', root: '/repo', selectedWorktreePath: '/repo/wt' };
    const session = { id: 'safe-session', title: 'Existing session', cwd: '/repo/wt' };
    let descriptor: Record<string, unknown> | null = null;
    const openCovenSession = compileFunction<(
      value: typeof project,
      attached: typeof session,
    ) => Promise<Record<string, unknown> | null>>(functionSource('openCovenSession'), {
      PsycheSessions: { isSafeCovenSessionId: () => true, isPlaceholderName: () => false },
      setStatus: () => undefined,
      state: { env: { coven_path: '/bin/coven' } },
      findCovenAttachment: () => null,
      covenAttachKey: () => 'project:safe-session',
      covenAttachInFlight: new Map(),
      covenWorktreeForSession: () => ({ path: '/repo/wt' }),
      resolveCurrentCovenAttachTarget: () => ({
        project,
        session,
        worktree: { path: '/repo/wt' },
      }),
      focusCovenAttachmentForCaller: async (
        opening: Promise<Record<string, unknown> | null>,
      ) => opening,
      activateProjectWorktree: async () => true,
      waitForTerminalLayout: async () => undefined,
      createThread: (options: Record<string, unknown>) => {
        descriptor = options;
        return options;
      },
    });

    await openCovenSession(project, session);

    expect(descriptor).toMatchObject({
      command: '/bin/coven',
      args: ['attach', 'safe-session'],
      launchKind: 'coven-attach',
      covenSessionId: 'safe-session',
    });
    expect(descriptor).not.toHaveProperty('env');
    expect(JSON.stringify(descriptor)).not.toContain('COVEN_SESSION_SOURCE');
  });

  it('copies one launch descriptor onto the thread and starts from that copy only', async () => {
    const state = { threads: [] as Array<Record<string, any>>, activeThreadId: null };
    let frame: (() => void) | null = null;
    const calls: Array<Record<string, any>> = [];
    const launch: Record<string, any> = {
      command: '/bin/coven', args: [],
      env: {}, projectRoot: '/repo', cwd: '/repo/wt',
      launchKind: 'coven-code',
    };
    const createThread = compileFunction<(opts: Record<string, any>) => Promise<Record<string, any>>>(
      functionSource('createThread'),
      {
        makeThreadId: () => 'thread-1',
        activeProject: () => null,
        activeWorkspaceRoot: () => null,
        preparePanePlacement: () => ({ key: 'layout', value: {} }),
        setStatus: () => undefined,
        commitPanePlacement: () => undefined,
        state,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: () => undefined,
        focusThread: () => undefined,
        requestAnimationFrame: (callback: () => void) => { frame = callback; },
        isLiveThread: (thread: Record<string, any>) => state.threads.includes(thread),
        spawnPty: (thread: Record<string, any>) => { calls.push(thread); },
        loadingPaneMetrics: compileFunction(
          functionSource('loadingPaneMetrics'),
          {},
        ),
      },
    );
    const thread = await createThread({
      project: { id: 'project' }, worktreePath: '/repo/wt', kind: 'coven-code', launch,
    });
    launch.args.push('mutated');
    launch.env.MUTATED = 'after';
    expect(thread.launch).toEqual({
      command: '/bin/coven', args: [],
      env: {}, projectRoot: '/repo', cwd: '/repo/wt',
      launchKind: 'coven-code', covenSessionId: null, promptDigest: null,
      metricsProvider: null,
    });
    expect(thread).toMatchObject({
      metricsGeneration: 0,
      metrics: null,
      metricsRefreshTimer: 0,
    });
    expect(frame).not.toBeNull();
    (frame as unknown as () => void)();
    expect(calls).toEqual([thread]);

    const invoked: Array<Record<string, any>> = [];
    const spawnPty = compileFunction<(value: Record<string, any>) => Promise<boolean>>(
      functionSource('spawnPty'),
      {
        ...spawnPtyRuntimeDeps,
        isLiveThread: () => true,
        invoke: async (_name: string, payload: Record<string, any>) => { invoked.push(payload); },
        pendingDataBuffers: new Map(),
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state: { activeThreadId: null },
        findProject: () => null,
        setProjectStatus: () => undefined,
        setStatus: () => undefined,
        refreshCovenSessions: () => Promise.resolve(),
      },
    );
    thread.command = '/bin/wrong';
    thread.args = ['wrong'];
    thread.env = { WRONG: 'yes' };
    await spawnPty(thread);
    expect(invoked[0]).toEqual({
      options: expect.objectContaining({
        threadId: 'thread-1', thread_id: 'thread-1',
        projectRoot: '/repo', project_root: '/repo', cwd: '/repo/wt',
        launchKind: 'coven-code', launch_kind: 'coven-code',
        covenSessionId: null, coven_session_id: null,
        command: '/bin/coven', args: [],
        env: {},
      }),
    });
    expect((invoked[0].options as Record<string, unknown>)).not.toHaveProperty('metricsProvider');
  });

  it('can wait for the first PTY start before reporting thread creation success', async () => {
    const state = { threads: [] as Array<Record<string, any>>, activeThreadId: null };
    const start = deferred<boolean>();
    let frame: (() => void) | null = null;
    let settled = false;
    const createThread = compileFunction<(
      opts: Record<string, any>,
    ) => Promise<Record<string, any> | null>>(
      functionSource('createThread'),
      {
        makeThreadId: () => 'thread-1',
        activeProject: () => null,
        activeWorkspaceRoot: () => '/repo',
        preparePanePlacement: () => ({ key: 'layout', value: {} }),
        setStatus: () => undefined,
        commitPanePlacement: () => undefined,
        state,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: () => undefined,
        focusThread: () => undefined,
        requestAnimationFrame: (callback: () => void) => { frame = callback; },
        isLiveThread: (thread: Record<string, any>) => state.threads.includes(thread),
        isPersistentThread: () => false,
        attachThreadClient: () => Promise.resolve(false),
        spawnPty: () => start.promise,
      },
    );

    const creation = createThread({
      worktreePath: '/repo',
      command: '/bin/coven',
      waitForPtyStart: true,
    }).then((thread) => {
      settled = true;
      return thread;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(frame).not.toBeNull();
    (frame as unknown as () => void)();
    await Promise.resolve();
    expect(settled).toBe(false);

    start.resolve(false);
    await expect(creation).resolves.toBeNull();
  });

  it('rejects thread creation before allocating a pane while the project is closing', async () => {
    const project = { id: 'project', root: '/repo', closing: true };
    const state = { threads: [] as Array<Record<string, any>>, activeThreadId: null };
    let placementAttempts = 0;
    let nativeCreateAttempts = 0;
    const createThread = compileFunction<(
      opts: Record<string, any>,
    ) => Promise<Record<string, any> | null>>(
      functionSource('createThread'),
      {
        makeThreadId: () => 'thread-1',
        activeProject: () => project,
        activeWorkspaceRoot: () => '/repo',
        preparePanePlacement: () => {
          placementAttempts += 1;
          return { key: 'layout', value: {} };
        },
        setStatus: () => undefined,
        commitPanePlacement: () => undefined,
        state,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: () => undefined,
        focusThread: () => undefined,
        requestAnimationFrame: () => 1,
        isLiveThread: () => true,
        isPersistentThread: () => true,
        createNativeSessionForThread: async () => {
          nativeCreateAttempts += 1;
        },
      },
    );

    await expect(createThread({ project, worktreePath: '/repo' })).resolves.toBeNull();

    expect(placementAttempts).toBe(0);
    expect(nativeCreateAttempts).toBe(0);
    expect(state.threads).toEqual([]);
  });

  it('admits a new persistent shell through native pre-admission before visible state', async () => {
    const project = { id: 'project', root: '/repo', name: 'Repo', closing: false };
    const state = {
      projects: [project],
      threads: [] as Array<Record<string, any>>,
      activeThreadId: null as string | null,
    };
    const events: string[] = [];
    const creates = new Map<string, number>();
    const projectNativeSessionCreateCount = (projectId: string) => creates.get(projectId) || 0;
    const createNativeSessionForThread = compileFunction<(
      thread: Record<string, any>,
      options?: Record<string, unknown>,
    ) => Promise<unknown>>(functionSource('createNativeSessionForThread'), {
      state,
      findProject: (id: string) =>
        state.projects.find((candidate) => candidate.id === id) || null,
      isLiveThread: (thread: Record<string, any>) => state.threads.includes(thread),
      nativeSessionCreatesByProject: creates,
      projectNativeSessionCreateCount,
      nativeSessionRequest: (thread: Record<string, any>) => ({
        id: thread.id,
        projectRoot: thread.launch.projectRoot,
        cwd: thread.launch.cwd,
        launchKind: thread.launch.launchKind,
      }),
      invoke: async (command: string) => {
        expect(command).toBe('native_session_create');
        expect(state.threads).toEqual([]);
        events.push('native-create');
      },
    });
    const createThread = compileFunction<(
      options: Record<string, any>,
    ) => Promise<Record<string, any> | null>>(functionSource('createThread'), {
      state,
      makeThreadId: () => 'thread',
      activeProject: () => project,
      activeWorkspaceRoot: () => project.root,
      preparePanePlacement: () => ({ key: 'layout', value: {} }),
      commitPanePlacement: () => { events.push('commit-placement'); },
      createNativeSessionForThread,
      setStatus: () => undefined,
      mountTerminal: () => { events.push('mount'); },
      focusThread: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      requestAnimationFrame: () => 1,
    });

    const thread = await createThread({
      project,
      worktreePath: project.root,
      name: 'Shell',
      kind: 'shell',
      launchKind: 'shell',
      projectRoot: project.root,
      cwd: project.root,
    });

    expect(thread).not.toBeNull();
    expect(state.threads).toEqual([thread]);
    expect(events).toEqual(['native-create', 'commit-placement', 'mount']);
    expect(projectNativeSessionCreateCount(project.id)).toBe(0);
  });

  it('routes restored project launches through Rust-owned startup authority', async () => {
    const project = {
      id: 'project',
      root: '/repo',
      nativeAuthorityReady: false,
    };
    const thread = { id: 'thread', projectId: project.id, closeStarted: false };
    const state = { threads: [thread] };
    const invocations: string[] = [];
    const creates = new Map<string, number>();
    const projectNativeSessionCreateCount = (projectId: string) => creates.get(projectId) || 0;
    const createNativeSessionForThread = compileFunction<(
      thread: Record<string, any>,
    ) => Promise<unknown>>(functionSource('createNativeSessionForThread'), {
      findProject: () => project,
      isLiveThread: (value: typeof thread) => state.threads.includes(value),
      nativeSessionCreatesByProject: creates,
      projectNativeSessionCreateCount,
      nativeSessionRequest: () => ({}),
      invoke: async (command: string) => {
        invocations.push(command);
      },
    });

    await expect(createNativeSessionForThread(thread)).resolves.toBeUndefined();

    expect(invocations).toEqual(['native_session_create']);
    expect(projectNativeSessionCreateCount(project.id)).toBe(0);
  });

  it('rejects native session creation when the owning project no longer exists', async () => {
    const thread = {
      id: 'stale-thread',
      projectId: 'removed-project',
      launch: {
        projectRoot: '/repo',
        cwd: '/repo',
        launchKind: 'coven-attach',
        covenSessionId: 'session',
      },
    };
    const state = { threads: [thread] };
    const invocations: string[] = [];
    const creates = new Map<string, number>();
    const createNativeSessionForThread = compileFunction<(
      value: typeof thread,
    ) => Promise<unknown>>(functionSource('createNativeSessionForThread'), {
      state,
      isLiveThread: (value: typeof thread) => state.threads.includes(value),
      findProject: () => null,
      nativeSessionCreatesByProject: creates,
      projectNativeSessionCreateCount: (projectId: string) => creates.get(projectId) || 0,
      nativeSessionRequest: () => ({}),
      invoke: async (command: string) => { invocations.push(command); },
    });

    await expect(createNativeSessionForThread(thread)).rejects.toThrow(
      'project no longer exists',
    );
    expect(invocations).toEqual([]);
    expect(creates.size).toBe(0);
  });

  it('does not resume a failed Coven attach retry after project removal', async () => {
    const project = { id: 'project', root: '/repo', name: 'Repo' };
    const thread = {
      id: 'thread',
      projectId: project.id,
      name: 'Coven attach',
      status: 'failed',
      startInFlight: false,
      closeStarted: false,
      closing: false,
      persistentLive: false,
      launch: {
        projectRoot: project.root,
        cwd: project.root,
        launchKind: 'coven-attach',
        covenSessionId: 'session',
      },
    };
    const state = {
      activeProjectId: project.id as string | null,
      activeThreadId: thread.id as string | null,
      activeFileId: null,
      projects: [project],
      threads: [thread],
      openFiles: [] as Array<Record<string, unknown>>,
    };
    const refresh = deferred<void>();
    const creates = new Map<string, number>();
    const nativeInvocations: string[] = [];
    const findProject = (id: string) =>
      state.projects.find((candidate) => candidate.id === id) || null;
    const isLiveThread = (value: typeof thread) =>
      state.threads.includes(value) && !value.closing;
    const createNativeSessionForThread = compileFunction<(
      value: typeof thread,
    ) => Promise<unknown>>(functionSource('createNativeSessionForThread'), {
      state,
      isLiveThread,
      findProject,
      nativeSessionCreatesByProject: creates,
      projectNativeSessionCreateCount: (projectId: string) => creates.get(projectId) || 0,
      nativeSessionRequest: () => ({}),
      invoke: async (command: string) => { nativeInvocations.push(command); },
    });
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('retryThread'), {
        findThread: (id: string) => state.threads.find((value) => value.id === id) || null,
        findProject,
        isLiveThread,
        refreshCovenSessions: () => refresh.promise,
        covenDiscovery: { phase: 'ready' },
        covenSessionsForProject: () => [{ id: 'session' }],
        setStatus: () => undefined,
        createNativeSessionForThread,
      },
    );
    const removeProject = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('removeProject'), {
        findProject,
        state,
        fileNavigationInFlight: false,
        fileDecisionInFlight: false,
        guardDirtyFiles: async () => true,
        projectNativeSessionCreateCount: () => 0,
        covenDiscovery: {},
        PsycheSessions: { invalidateCovenRequests: (value: unknown) => value },
        closeThread: async () => {
          thread.closeStarted = true;
          thread.closing = true;
          state.threads = [];
          state.activeThreadId = null;
          return true;
        },
        beginWorkspaceSaveCriticalSection: async () => ({}),
        flushWorkspaceSaveCriticalSection: async () => undefined,
        finishWorkspaceSaveCriticalSection: async () => undefined,
        startCovenPolling: () => undefined,
        invoke: async (command: string) => {
          expect(command).toBe('native_project_close');
          return true;
        },
        setStatus: () => undefined,
        renderPaneWorkspace: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        syncPaneMetricsVisibility: () => undefined,
        syncProjectBrowser: () => undefined,
        refreshStatusController: () => undefined,
      },
    );

    const retry = retryThread(thread.id);
    await Promise.resolve();
    await expect(removeProject(project.id)).resolves.toBe(false);
    refresh.resolve();

    await expect(retry).resolves.toBe(true);
    await expect(removeProject(project.id)).resolves.toBe(true);
    expect(state.projects).toEqual([]);
    expect(state.threads).toEqual([]);
    expect(nativeInvocations).toEqual(['native_session_create']);
  });

  it('suppresses initial terminal focus only when thread creation requests it', async () => {
    const state = { threads: [] as Array<Record<string, any>>, activeThreadId: null };
    const focusCalls: Array<{
      id: string;
      options?: { focusTerminal?: boolean };
    }> = [];
    let nextId = 0;
    const createThread = compileFunction<(opts: Record<string, any>) => Promise<Record<string, any>>>(
      functionSource('createThread'),
      {
        makeThreadId: () => `thread-${nextId += 1}`,
        activeProject: () => null,
        activeWorkspaceRoot: () => '/repo',
        preparePanePlacement: () => ({ key: 'layout', value: {} }),
        setStatus: () => undefined,
        commitPanePlacement: () => undefined,
        state,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: () => undefined,
        focusThread: (
          id: string,
          options?: { focusTerminal?: boolean },
        ) => {
          focusCalls.push({ id, options });
        },
        requestAnimationFrame: () => undefined,
        isLiveThread: () => true,
        spawnPty: () => undefined,
      },
    );

    await createThread({
      worktreePath: '/repo',
      command: '/bin/zsh',
      focusTerminal: false,
    });
    await createThread({
      worktreePath: '/repo',
      command: '/bin/zsh',
    });

    expect(focusCalls).toEqual([
      { id: 'thread-1', options: { focusTerminal: false } },
      { id: 'thread-2', options: undefined },
    ]);
  });

  it('falls back to opts.metricsProvider when launch omits it and preserves launch precedence', async () => {
    const createThread = compileFunction<(opts: Record<string, any>) => Promise<Record<string, any>>>(
      functionSource('createThread'),
      {
        makeThreadId: () => 'thread-1',
        activeProject: () => null,
        activeWorkspaceRoot: () => null,
        preparePanePlacement: () => ({ key: 'layout', value: {} }),
        setStatus: () => undefined,
        commitPanePlacement: () => undefined,
        state: { threads: [], activeThreadId: null },
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: () => undefined,
        focusThread: () => undefined,
        requestAnimationFrame: () => undefined,
        isLiveThread: () => true,
        spawnPty: () => undefined,
      },
    );

    const fallbackThread = await createThread({
      project: { id: 'project' },
      worktreePath: '/repo/wt',
      metricsProvider: 'agent',
      launch: {
        command: '/bin/coven',
        args: ['attach', COVEN_SESSION_ID],
        env: {},
        projectRoot: '/repo',
        cwd: '/repo/wt',
        launchKind: 'coven-attach',
        covenSessionId: COVEN_SESSION_ID,
      },
    });
    expect(fallbackThread.launch.metricsProvider).toBe('agent');

    const explicitThread = await createThread({
      project: { id: 'project' },
      worktreePath: '/repo/wt',
      metricsProvider: 'agent',
      launch: {
        command: '/bin/coven',
        args: ['attach', COVEN_SESSION_ID],
        env: {},
        projectRoot: '/repo',
        cwd: '/repo/wt',
        launchKind: 'coven-attach',
        covenSessionId: COVEN_SESSION_ID,
        metricsProvider: 'coven',
      },
    });
    expect(explicitThread.launch.metricsProvider).toBe('coven');
  });

  it('validates Coven before revealing or mutating the terminal workspace', async () => {
    const state = {
      env: { coven_path: null },
      threads: [] as Array<Record<string, unknown>>,
    };
    let shown = 0;
    let created = 0;
    let status = '';
    const spawnCovenThread = compileFunction<(project: Record<string, unknown>) => Promise<null>>(
      functionSource('spawnCovenThread'),
      {
        state,
        activeProject: () => ({ id: 'project', root: '/repo' }),
        setStatus: (message: string) => { status = message; },
        showTerminalView: async () => { shown += 1; return true; },
        requestAnimationFrame: (callback: () => void) => callback(),
        covenCliLaunch: () => { throw new Error('must not build launch'); },
        createThread: () => { created += 1; },
      },
    );

    await expect(spawnCovenThread({ id: 'project', root: '/repo' })).resolves.toBeNull();
    expect(status).toBe('Coven CLI not found — install @opencoven/cli and restart Psyche');
    expect({ shown, created, threads: state.threads.length }).toEqual({ shown: 0, created: 0, threads: 0 });
  });

  it('reveals the terminal, waits one frame, then creates Coven', async () => {
    const order: string[] = [];
    const project = { id: 'project', root: '/repo' };
    const spawnCovenThread = compileFunction<(value: typeof project) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnCovenThread'),
      {
        state: { env: { coven_path: '/bin/coven' } },
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo' }),
        setStatus: () => undefined,
        showTerminalView: async () => { order.push('show'); return true; },
        requestAnimationFrame: (callback: () => void) => { order.push('frame'); callback(); },
        covenCliLaunch: () => ({
          command: '/bin/coven',
          args: [],
          cwd: '/repo',
          launchKind: 'coven-code',
        }),
        createThread: (options: Record<string, unknown>) => { order.push('create'); return options; },
      },
    );

    const thread = await spawnCovenThread(project);
    expect(order).toEqual(['show', 'frame', 'create']);
    expect(thread).toMatchObject({ project, kind: 'coven-code', name: 'Coven CLI' });
  });

  it('tracks project session creation until native session creation settles', async () => {
    const project = { id: 'project', root: '/repo' };
    const nativeCreation = deferred<unknown>();
    const nativeCreationStarted = deferred<void>();
    const state = {
      projects: [project],
      threads: [] as Array<Record<string, unknown>>,
      activeThreadId: null,
    };
    const creates = new Map<string, number>();
    const projectNativeSessionCreateCount = (projectId: string) =>
      creates.get(projectId) || 0;
    const createNativeSessionForThread = compileFunction<(
      thread: Record<string, unknown>,
      options?: { mode?: string },
    ) => Promise<unknown>>(functionSource('createNativeSessionForThread'), {
      findProject: (id: string) => state.projects.find(candidate => candidate.id === id) || null,
      isLiveThread: (thread: Record<string, unknown>) => state.threads.includes(thread),
      nativeSessionCreatesByProject: creates,
      projectNativeSessionCreateCount,
      nativeSessionRequest: () => ({}),
      invoke: async (command: string) => {
        expect(command).toBe('native_session_create');
        nativeCreationStarted.resolve();
        return nativeCreation.promise;
      },
    });
    const createThread = compileFunction<(
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('createThread'),
      {
        state,
        makeThreadId: () => 'shell-thread',
        activeProject: () => project,
        activeWorkspaceRoot: () => '/repo',
        preparePanePlacement: () => ({ key: 'layout', value: {} }),
        commitPanePlacement: () => undefined,
        setStatus: () => undefined,
        createNativeSessionForThread,
        mountTerminal: () => undefined,
        focusThread: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        requestAnimationFrame: () => undefined,
      },
    );

    const pending = createThread({
      project,
      command: '/bin/zsh',
      args: [],
      projectRoot: '/repo',
      cwd: '/repo',
      worktreePath: '/repo',
      launchKind: 'shell',
    });
    await nativeCreationStarted.promise;
    expect(projectNativeSessionCreateCount(project.id)).toBe(1);
    expect(state.threads).toEqual([]);

    nativeCreation.resolve({});
    await expect(pending).resolves.toMatchObject({
      id: 'shell-thread',
      projectId: 'project',
    });
    expect(projectNativeSessionCreateCount(project.id)).toBe(0);
  });
});
