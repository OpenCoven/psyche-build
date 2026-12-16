import { describe, expect, it, vi } from 'vitest';
import { createPtyClient, routePtyBatch } from '../../native/desktop/psyche-build-tauri/web/runtime/pty-client';
import { createDeferred as deferred } from '../utils/deferred.js';
import {
  mainJs,
  COVEN_SESSION_ID,
  runtimeThreadIds,
  functionSource,
  compileFunction,
  flushPromises,
  spawnPtyRuntimeDeps,
} from './fixtures.js';

describe('native Coven launch routing', () => {
  it.each([
    ['start', async () => undefined],
    ['reattach', async () => { throw new Error('PTY already running for thread'); }],
  ])(
    'does not immediately refresh Coven sessions after bare local CLI %s',
    async (_mode, invokePtyStart) => {
      const source = functionSource('spawnPty');
      expect(source).not.toContain('if (launch.launchKind === "coven-code") refreshCovenSessions();');

      const refreshCalls: string[] = [];
      const thread = {
        id: 'thread-1', projectId: 'project', status: 'failed', spawning: false,
        closing: false, closeStarted: false, startInFlight: false, stopRequested: false,
        ptyStarted: false, launch: {
          command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
          launchKind: 'coven-code',
        }, term: { cols: 120, rows: 40, write: () => undefined },
      };
      const state = { threads: [thread], activeThreadId: thread.id };
      const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(source, {
        ...spawnPtyRuntimeDeps,
        adoptRunningPty: () => Promise.resolve(true),
        invoke: async (command: string) => {
          if (command === 'pty_start') return invokePtyStart();
          if (command === 'pty_current_generation') return 1;
          return undefined;
        },
        isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
        pendingDataBuffers: new Map(),
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => ({ id: 'project' }),
        setStatus: () => undefined,
        stopThreadPty: () => Promise.resolve(false),
        refreshCovenSessions: async () => { refreshCalls.push('refresh'); },
      });

      await expect(spawnPty(thread)).resolves.toBe(true);
      expect(thread.status).toBe('running');
      expect(thread.ptyStarted).toBe(true);
      expect(refreshCalls).toEqual([]);
    },
  );

  it('prevents rapid double retry while a retry start is in flight', async () => {
    let resolveStart: (() => void) | null = null;
    let starts = 0;
    const thread = {
      id: 'thread-1', projectId: 'project', status: 'failed', spawning: false,
      closing: false, closeStarted: false, startInFlight: false, stopRequested: false,
      ptyStarted: false, launch: {
        command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: 'coven-code',
      }, term: null,
    };
    const state = { threads: [thread], activeThreadId: thread.id };
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('spawnPty'), {
        ...spawnPtyRuntimeDeps,
        invoke: () => { starts += 1; return new Promise<void>((resolve) => { resolveStart = resolve; }); },
        isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
        pendingDataBuffers: new Map(),
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => ({ id: 'project' }),
        setStatus: () => undefined,
        stopThreadPty: () => Promise.resolve(false),
        refreshCovenSessions: () => Promise.resolve(),
      },
    );
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('retryThread'), {
        findThread: () => thread,
        isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
        spawnPty,
      },
    );

    const first = retryThread(thread.id);
    await expect(retryThread(thread.id)).resolves.toBe(false);
    expect(starts).toBe(1);
    expect(thread.status).toBe('starting');
    (resolveStart as unknown as () => void)();
    await expect(first).resolves.toBe(true);
  });

  it('revalidates an attachment before retrying its PTY', async () => {
    const source = functionSource('retryThread');
    expect(source).toContain('await refreshCovenSessions()');
    expect(source).toContain('covenDiscovery.phase === "ready"');
    expect(source).toContain('session.id === thread.launch.covenSessionId');
    expect(source.indexOf('await refreshCovenSessions()')).toBeLessThan(
      source.indexOf('spawnPty(thread)'),
    );

    const thread = {
      id: 'attached', projectId: 'alpha', status: 'failed', startInFlight: false,
      closeStarted: false,
      launch: { launchKind: 'coven-attach', covenSessionId: 'gone' },
    };
    let spawns = 0;
    const statuses: Array<[string, string]> = [];
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      source,
      {
        findThread: () => thread,
        findProject: () => ({ id: 'alpha', root: '/alpha' }),
        isLiveThread: () => true,
        refreshCovenSessions: async () => undefined,
        covenDiscovery: { phase: 'ready' },
        covenSessionsForProject: () => [],
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        spawnPty: () => { spawns += 1; return Promise.resolve(true); },
      },
    );

    await expect(retryThread(thread.id)).resolves.toBe(false);
    expect(spawns).toBe(0);
    expect(statuses).toEqual([[
      'Coven session is no longer available; refresh the rail before retrying', 'warn',
    ]]);
  });

  it('blocks confirmed recovery resolution for the complete attachment retry', async () => {
    const refresh = deferred<void>();
    const thread: Record<string, any> = {
      id: 'accepted-thread',
      projectId: 'project',
      name: 'Codex CLI',
      status: 'failed',
      closeStarted: false,
      startInFlight: false,
      persistentLive: false,
      launch: {
        launchKind: 'coven-attach',
        covenSessionId: COVEN_SESSION_ID,
        recoveryRequired: true,
      },
    };
    const project = { id: 'project', root: '/repo', closing: false };
    const state = { threads: [thread] };
    let nativeCreates = 0;
    let resolutionCloses = 0;
    const statuses: Array<[string, string]> = [];
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('retryThread'),
      {
        findThread: (id: string) => state.threads.find(candidate => candidate.id === id) || null,
        findProject: () => project,
        isLiveThread: (candidate: Record<string, any>) =>
          state.threads.includes(candidate) && !candidate.closing,
        refreshCovenSessions: () => refresh.promise,
        covenDiscovery: { phase: 'ready' },
        covenSessionsForProject: () => [{ id: COVEN_SESSION_ID }],
        noteStatusActivity: () => undefined,
        invoke: async (command: string) => {
          if (command === 'native_session_create') nativeCreates += 1;
          return true;
        },
        attachThreadClient: async () => true,
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
      },
    );
    const resolveCovenLaunchRecovery = compileFunction<(
      candidate: Record<string, any>,
    ) => Promise<boolean>>(
      functionSource('resolveCovenLaunchRecovery'),
      {
        isLiveThread: () => true,
        closeThread: async () => {
          resolutionCloses += 1;
          return true;
        },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
      },
    );

    const retry = retryThread(thread.id);
    expect(thread.retryInFlight).toBeInstanceOf(Promise);
    await expect(resolveCovenLaunchRecovery(thread)).resolves.toBe(false);
    expect(resolutionCloses).toBe(0);

    refresh.resolve();
    await expect(retry).resolves.toBe(true);
    expect(nativeCreates).toBe(1);
    expect(thread.retryInFlight).toBeNull();
    expect(statuses[0]).toEqual([
      'Codex CLI Coven launch is still settling; wait before resolving recovery',
      'warn',
    ]);
  });

  it('retries a bare Coven CLI durable session without a stale Coven session id', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const nativeSessionRequest = compileFunction<(
      thread: Record<string, any>,
    ) => Record<string, unknown>>(functionSource('nativeSessionRequest'), {});
    const thread = {
      id: 'code-thread',
      name: 'Coven CLI',
      projectId: 'alpha',
      status: 'failed',
      startInFlight: false,
      closeStarted: false,
      persistentLive: false,
      launch: {
        projectRoot: '/repo',
        cwd: '/repo/wt',
        launchKind: 'coven-code',
        covenSessionId: 'stale-session-id',
      },
    };
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('retryThread'),
      {
        findThread: () => thread,
        findProject: () => ({ id: 'alpha', root: '/repo', closing: false }),
        isLiveThread: () => true,
        invoke: async (_command: string, payload: Record<string, unknown>) => {
          requests.push(payload);
        },
        nativeSessionRequest,
        attachThreadClient: async () => true,
      },
    );

    await expect(retryThread(thread.id)).resolves.toBe(true);
    expect(requests).toEqual([{
      request: {
        id: 'code-thread',
        projectRoot: '/repo',
        cwd: '/repo/wt',
        launchKind: 'coven-code',
      },
    }]);
    expect(requests[0]?.request).not.toHaveProperty('covenSessionId');
  });

  it('adopts an already-running Rust PTY response as the live retry', async () => {
    const writes: Array<{ bytes: Uint8Array; callback: () => void }> = [];
    const ackedSequences: number[] = [];
    runtimeThreadIds.add('thread-1');
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'pty_start') throw new Error('PTY already running for thread');
      if (command === 'pty_current_generation') return 1;
      if (command === 'pty_ack') ackedSequences.push(args?.sequence as number);
      return undefined;
    });
    const controller = createPtyClient({
      threadId: 'thread-1',
      invoke,
      visible: true,
      write(bytes, callback) {
        writes.push({ bytes, callback });
      },
    });
    await controller.markPtyStarted();
    expect(routePtyBatch({
      threadId: 'thread-1',
      sequence: 1,
      bytes: [1],
      byteCount: 1,
    })).toBe(true);
    writes[0].callback();
    await flushPromises();
    expect(routePtyBatch({
      threadId: 'thread-1',
      sequence: 2,
      bytes: [2],
      byteCount: 1,
    })).toBe(true);
    writes[1].callback();
    await flushPromises();

    const thread = {
      id: 'thread-1', projectId: 'project', status: 'failed', spawning: false,
      closing: false, closeStarted: false, startInFlight: false, stopRequested: true,
      ptyStarted: false, launch: {
        command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: 'coven-code',
      }, term: { cols: 120, rows: 40, write: () => undefined },
      terminalController: controller,
    };
    const state = { threads: [thread], activeThreadId: thread.id };

    const projectLevels: string[] = [];
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('spawnPty'), {
        ...spawnPtyRuntimeDeps,
        invoke,
        isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: (_project: unknown, level: string) => { projectLevels.push(level); },
        findProject: () => ({ id: 'project' }),
        setStatus: () => undefined,
        stopThreadPty: () => Promise.resolve(false),
        refreshCovenSessions: () => Promise.resolve(),
      },
    );

    await expect(spawnPty(thread)).resolves.toBe(true);
    expect(thread.status).toBe('running');
    expect(thread.ptyStarted).toBe(true);
    expect(thread.stopRequested).toBe(false);
    expect(projectLevels).toEqual(['ok']);
    expect(routePtyBatch({
      threadId: 'thread-1',
      sequence: 3,
      bytes: [3],
      byteCount: 1,
      generation: 1,
    })).toBe(true);
    expect(Array.from(writes[2].bytes)).toEqual([3]);
    writes[2].callback();
    await flushPromises();
    expect(ackedSequences).toEqual([1, 2, 3]);
  });

  it('resets stale runtime state only when a PTY retry actually starts', async () => {
    const source = functionSource('spawnPty');
    expect(source).toMatch(
      /thread\.lastOutputAt = 0;[\s\S]{0,80}thread\.isWorking = false;[\s\S]{0,80}thread\.sidebarStatusKey = "busy";/,
    );
    expect(source).toMatch(
      /attentionTracker\.forget\(thread\.id\);[\s\S]{0,80}thread\.needsAttention = false;[\s\S]{0,80}thread\.attentionReason = null;[\s\S]{0,80}syncThreadAttentionChrome\(thread\);/,
    );

    const refreshSnapshots: Array<Record<string, unknown>> = [];
    const chromeSnapshots: Array<Record<string, unknown>> = [];
    const forgotten: string[] = [];
    const thread = {
      id: 'thread-1', projectId: 'project', status: 'failed', spawning: false,
      closing: false, closeStarted: false, startInFlight: false, stopRequested: true,
      ptyStarted: false, lastOutputAt: 12_345, isWorking: true, sidebarStatusKey: 'attention',
      needsAttention: true, attentionReason: 'question',
      launch: {
        command: '/bin/zsh', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: 'shell', covenSessionId: null,
      }, term: null, terminalController: null as Record<string, unknown> | null,
    };
    const state = { threads: [thread], activeThreadId: null };
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(source, {
      attentionTracker: {
        forget: (id: string) => { forgotten.push(id); },
      },
      syncThreadAttentionChrome: (value: typeof thread) => {
        chromeSnapshots.push({
          needsAttention: value.needsAttention,
          attentionReason: value.attentionReason,
        });
      },
      ensureThreadPtyController(current: typeof thread) {
        if (current.terminalController) return current.terminalController;
        const controller = {
          prepareForPtyStart: () => 1,
          restoreAfterFailedPtyStart: () => undefined,
          adoptRunningPty: () => Promise.resolve(false),
          markPtyStarted: () => Promise.resolve(false),
          stopPtyDelivery: () => undefined,
          dispose: () => undefined,
        };
        current.terminalController = controller;
        return controller;
      },
      invoke: async () => undefined,
      isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
      pendingDataBuffers: new Map(),
      syncThreadPaneMetadata: () => undefined,
      refreshSidebar: () => {
        refreshSnapshots.push({
          lastOutputAt: thread.lastOutputAt,
          isWorking: thread.isWorking,
          sidebarStatusKey: thread.sidebarStatusKey,
          needsAttention: thread.needsAttention,
          attentionReason: thread.attentionReason,
          status: thread.status,
          spawning: thread.spawning,
        });
      },
      refreshTabs: () => undefined,
      state,
      setProjectStatus: () => undefined,
      findProject: () => ({ id: 'project' }),
      setStatus: () => undefined,
      stopThreadPty: () => Promise.resolve(false),
      refreshCovenSessions: () => Promise.resolve(),
    });

    await expect(spawnPty(thread)).resolves.toBe(true);
    expect(forgotten).toEqual(['thread-1']);
    expect(chromeSnapshots[0]).toEqual({
      needsAttention: false,
      attentionReason: null,
    });
    expect(refreshSnapshots[0]).toEqual({
      lastOutputAt: 0,
      isWorking: false,
      sidebarStatusKey: 'busy',
      needsAttention: false,
      attentionReason: null,
      status: 'starting',
      spawning: true,
    });

    const guarded = {
      ...thread,
      id: 'thread-2',
      startInFlight: true,
      stopRequested: true,
      lastOutputAt: 77,
      isWorking: true,
      sidebarStatusKey: 'active',
      needsAttention: true,
      attentionReason: 'turn',
    };
    state.threads.push(guarded);
    await expect(spawnPty(guarded)).resolves.toBe(false);
    expect(guarded).toMatchObject({
      lastOutputAt: 77,
      isWorking: true,
      sidebarStatusKey: 'active',
      needsAttention: true,
      attentionReason: 'turn',
      stopRequested: true,
    });
    expect(forgotten).toEqual(['thread-1']);
  });

  it('resets stop coordination for retry and stops the retried PTY once on close', async () => {
    const calls: string[] = [];
    const thread = {
      id: 'thread-1', projectId: 'project', worktreePath: '/repo', status: 'exited',
      spawning: false, closing: false, closeStarted: false, startInFlight: false,
      stopRequested: true, ptyStarted: false,
      launch: {
        command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: 'coven-code',
      }, term: { cols: 120, rows: 40, dispose: () => { calls.push('dispose'); } },
    };
    const state = { threads: [thread], activeThreadId: thread.id };
    const invoke = async (command: string) => { calls.push(command); };
    const stopThreadPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('stopThreadPty'), { invoke },
    );
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('spawnPty'), {
        ...spawnPtyRuntimeDeps,
        invoke,
        isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
        pendingDataBuffers: new Map(),
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => ({ id: 'project' }),
        setStatus: () => undefined,
        stopThreadPty,
        refreshCovenSessions: () => Promise.resolve(),
      },
    );
    const retryThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('retryThread'), {
        findThread: () => thread,
        isLiveThread: (value: typeof thread) => state.threads.includes(value) && !value.closing,
        spawnPty,
      },
    );
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      forgetThreadInSets: () => undefined,
      findThread: () => thread,
      detachThreadPane: () => null,
      retainFileFocusAfterThreadRemoval: () => false,
      pendingDataBuffers: new Map(),
      stopThreadPty,
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: () => ({ id: 'project' }),
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => undefined,
    });

    await expect(retryThread(thread.id)).resolves.toBe(true);
    expect(thread.stopRequested).toBe(false);
    (thread as typeof thread & { terminalController: { dispose(): void } }).terminalController.dispose =
      () => { calls.push('dispose'); };
    await expect(closeThread(thread.id)).resolves.toBe(true);
    await expect(closeThread(thread.id)).resolves.toBe(false);
    expect(calls.filter((call) => call === 'pty_stop')).toHaveLength(1);
    expect(calls.filter((call) => call === 'dispose')).toHaveLength(1);
    expect(state.threads).toEqual([]);
  });

  it.each(['failed', 'exited'])('issues one guarded stop when closing a retained %s pane', async (status) => {
    const thread = {
      id: 'thread-1', projectId: 'project', worktreePath: '/repo', status,
      spawning: false, closing: false, closeStarted: false, startInFlight: false,
      stopRequested: false, ptyStarted: false, term: null,
    };
    const state = { threads: [thread], activeThreadId: thread.id };
    let stopCalls = 0;
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      forgetThreadInSets: () => undefined,
      findThread: () => thread,
      detachThreadPane: () => null,
      retainFileFocusAfterThreadRemoval: () => false,
      pendingDataBuffers: new Map(),
      stopThreadPty: () => { stopCalls += 1; return Promise.resolve(true); },
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: () => ({ id: 'project' }),
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => undefined,
    });

    await expect(closeThread(thread.id)).resolves.toBe(true);
    expect(stopCalls).toBe(1);
    expect(state.threads).toEqual([]);
  });

  it('keeps a rejected PTY stop guarded and reports the failure once', async () => {
    const warnings: string[] = [];
    const thread = { id: 'thread-1', stopRequested: false };
    let stopCalls = 0;
    const stopThreadPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('stopThreadPty'), {
        invoke: async () => { stopCalls += 1; throw new Error('stop unavailable'); },
        console: { warn: (message: string) => { warnings.push(message); } },
      },
    );

    await expect(stopThreadPty(thread)).resolves.toBe(false);
    await expect(stopThreadPty(thread)).resolves.toBe(false);
    expect(stopCalls).toBe(1);
    expect(thread.stopRequested).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('thread-1');
    expect(warnings[0]).toContain('stop unavailable');
  });

  it('stops once when close wins a start and ignores late lifecycle callbacks', async () => {
    let resolveStart: (() => void) | null = null;
    let stopCalls = 0;
    const thread = {
      id: 'thread-1', projectId: 'project', worktreePath: '/repo', status: 'starting',
      spawning: true, closing: false, closeStarted: false, startInFlight: false,
      stopRequested: false, ptyStarted: false,
      launch: {
        command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: 'coven-code',
      }, term: { cols: 120, rows: 40, dispose: () => undefined },
    };
    const state = { threads: [thread], activeThreadId: thread.id };
    const invoke = (command: string) => {
      if (command === 'pty_start') return new Promise<void>((resolve) => { resolveStart = resolve; });
      if (command === 'pty_stop') stopCalls += 1;
      return Promise.resolve();
    };
    const isLiveThread = (value: typeof thread) => state.threads.includes(value) && !value.closing;
    const stopThreadPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('stopThreadPty'), { invoke },
    );
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('spawnPty'), {
        ...spawnPtyRuntimeDeps,
        invoke, isLiveThread, stopThreadPty,
        pendingDataBuffers: new Map(),
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => ({ id: 'project' }),
        setStatus: () => undefined,
      },
    );
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      forgetThreadInSets: () => undefined,
      findThread: () => state.threads.find((value) => value.id === thread.id) || null,
      detachThreadPane: () => null,
      retainFileFocusAfterThreadRemoval: () => false,
      pendingDataBuffers: new Map(),
      stopThreadPty,
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: () => ({ id: 'project' }),
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => undefined,
    });
    const handlePtyExit = compileFunction<(payload: { thread_id: string }) => Promise<boolean>>(
      functionSource('handlePtyExit'), {
        clearThreadAttention: () => undefined,
        findThread: () => state.threads.find((value) => value.id === thread.id) || null,
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => ({ id: 'project' }),
      },
    );

    const starting = spawnPty(thread);
    await expect(closeThread(thread.id)).resolves.toBe(true);
    await expect(closeThread(thread.id)).resolves.toBe(false);
    (resolveStart as unknown as () => void)();
    await expect(starting).resolves.toBe(false);
    expect(stopCalls).toBe(1);
    await expect(handlePtyExit({ thread_id: thread.id })).resolves.toBe(false);
    expect(state.threads).toEqual([]);
  });

  it.each(['resolve', 'already-running'])(
    'does not resurrect an exited PTY when its start later settles via %s',
    async (settlement) => {
      let resolveStart: (() => void) | null = null;
      let rejectStart: ((error: Error) => void) | null = null;
      let starts = 0;
      const thread = {
        id: 'thread-1', projectId: 'project', status: 'starting', spawning: true,
        closing: false, closeStarted: false, startInFlight: false, exitDuringStart: false,
        stopRequested: false, ptyStarted: false, launch: {
          command: '/bin/coven', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
          launchKind: 'coven-code',
        }, term: { cols: 120, rows: 40, write: () => undefined },
      };
      const state = { threads: [thread], activeThreadId: thread.id };
      const isLiveThread = (value: typeof thread) => state.threads.includes(value) && !value.closing;
      const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
        functionSource('spawnPty'), {
          ...spawnPtyRuntimeDeps,
          invoke: () => {
            starts += 1;
            return new Promise<void>((resolve, reject) => {
              resolveStart = resolve;
              rejectStart = reject;
            });
          },
          isLiveThread,
          pendingDataBuffers: new Map(),
          syncThreadPaneMetadata: () => undefined,
          refreshSidebar: () => undefined,
          refreshTabs: () => undefined,
          state,
          setProjectStatus: () => undefined,
          findProject: () => ({ id: 'project' }),
          setStatus: () => undefined,
          stopThreadPty: () => Promise.resolve(false),
        },
      );
      const retryThread = compileFunction<(id: string) => Promise<boolean>>(
        functionSource('retryThread'), {
          findThread: () => thread,
          isLiveThread,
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
          findProject: () => ({ id: 'project' }),
        },
      );

      const starting = spawnPty(thread);
      expect(thread.startInFlight).toBe(true);
      await expect(handlePtyExit({ thread_id: thread.id })).resolves.toBe(true);
      expect(thread.status).toBe('exited');
      expect(thread.startInFlight).toBe(true);
      await expect(retryThread(thread.id)).resolves.toBe(false);
      expect(starts).toBe(1);

      if (settlement === 'resolve') {
        (resolveStart as unknown as () => void)();
      } else {
        (rejectStart as unknown as (error: Error) => void)(new Error('PTY already running for thread'));
      }
      await expect(starting).resolves.toBe(false);
      expect(thread.startInFlight).toBe(false);
      expect(thread.status).toBe('exited');
      expect(thread.ptyStarted).toBe(false);
      expect(thread.exitDuringStart).toBe(false);
      expect(starts).toBe(1);
    },
  );

  it('offers retry from the pane menu only for failed and exited panes', () => {
    const source = functionSource('mountTerminal');

    // The header dropped its retry button, so the pane's context menu is the
    // only place the action can live - the sidebar row cannot carry it, since
    // exited rows are hidden from the rail.
    expect(source).not.toContain('terminal-pane-retry');
    expect(source).toMatch(
      /thread\.status === "exited" \|\| thread\.status === "failed"[\s\S]*label: "Retry"/
    );
    expect(source).toMatch(/label: "Retry"[\s\S]*retryThread\(thread\.id\)/);

    // The in-flight guard that the old hidden-button logic enforced still lives
    // in retryThread itself, which its own lifecycle tests cover.
    expect(functionSource('retryThread')).toMatch(
      /thread\.startInFlight \|\| thread\.retryInFlight \|\| thread\.closeStarted/,
    );
    expect(functionSource('retryThread')).toMatch(
      /thread\.status !== "exited" && thread\.status !== "failed"/
    );
  });

  it('keeps Coven available only through explicit guarded launch surfaces', () => {
    expect(mainJs).toContain('Launch a lane — Coven, a shell, or a browser');
    expect(mainJs).not.toContain('No terminal pane yet — opening Psyche…');
    expect(mainJs).not.toMatch(/canvas-empty-sub[\s\S]{0,200}Psyche TUI/);
    expect(mainJs).not.toMatch(/function\s+ensureProjectPsyche\s*\(/);
    expect(mainJs).not.toMatch(/function\s+spawnDefaultThread(?:In)?\s*\(/);
    expect(mainJs).toMatch(/cmd:\s*"\/new-thread"[\s\S]*?run:\s*runNewThreadCommand/);
    expect(mainJs).toMatch(/cmd:\s*"\/new-shell"[\s\S]*?run:\s*runNewShellCommand/);
    expect(mainJs).toMatch(/cmd:\s*"\/new-psyche"[\s\S]*?run:\s*runNewPsycheCommand/);
    expect(functionSource('runNewThreadCommand')).toContain(
      'return ensureProjectCoven(activeProject());',
    );
    expect(functionSource('runNewShellCommand')).toMatch(/return createTerminalPane\(\);/);
    expect(functionSource('runNewPsycheCommand')).toMatch(/spawnPsycheThread/);
    expect(functionSource('spawnAgentThread')).toMatch(
      /if \(entry\.id === "coven-code"\) \{[\s\S]*return ensureProjectCoven\(project\);[\s\S]*\}\s*var userPrompt[\s\S]*if \(!\(await showTerminalView\(\)\)\) return null;/,
    );
    expect(functionSource('setActiveProject')).not.toContain('ensureProjectCoven');
    expect(functionSource('setActiveProject')).not.toContain('ensureCoven');
    expect(functionSource('openProjectPicker')).not.toContain('ensureProjectCoven');
    expect(functionSource('boot')).not.toContain('ensureProjectCoven');
    expect(mainJs).toContain('label: "Open Coven CLI"');
    expect(mainJs).toMatch(
      /label: "Open Coven CLI"[\s\S]*await ensureProjectCoven\(project\);/,
    );
    expect(mainJs).toMatch(/\/new-thread[\s\S]*\/new-shell[\s\S]*\/new-psyche/);
  });
});
