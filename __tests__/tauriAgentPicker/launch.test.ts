import { describe, expect, it, vi } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  compileFunctionWithState,
  type PickerProject,
} from './fixtures.js';

describe('Tauri agent picker', () => {
  it('launches the selected agent with the composer prompt', async () => {
    let spawned: [string, unknown, string] | null = null;
    let closed = false;
    let synced = 0;
    let hidden = 0;
    let focused = 0;
    const commandInput = {
      value: 'Fix the failing tests',
      focus: () => { focused += 1; },
    };
    const controller = compileFunctionWithState<() => Promise<string | null>>(
      functionSource('launchSelectedAgent'),
      {
        covenLaunchGate: () => null,
        agentLaunchOptions: () => [
          { id: 'coven-code' },
          { id: 'codex' },
        ],
        closeAgentPicker: () => { closed = true; },
        spawnAgentThread: async (agentId: string, project: unknown, prompt: string) => {
          spawned = [agentId, project, prompt];
          return agentId;
        },
        activeProject: () => ({ id: 'project', root: '/repo' }),
        commandInput,
        hidePalette: () => { hidden += 1; },
        syncComposerChrome: () => { synced += 1; },
      },
      { agentPickerIndex: 1, agentLaunchInFlight: false },
    );

    await expect(controller.fn()).resolves.toBe('codex');
    expect(closed).toBe(true);
    expect(spawned).toEqual([
      'codex',
      { id: 'project', root: '/repo' },
      'Fix the failing tests',
    ]);
    expect(commandInput.value).toBe('');
    expect(hidden).toBe(1);
    expect(synced).toBe(1);
    expect(focused).toBe(0);
  });

  it('keeps composer focus unchanged when a standalone Coven launch returns no thread', async () => {
    let focused = 0;
    const commandInput = {
      value: 'Keep this draft',
      focus: () => { focused += 1; },
    };
    const controller = compileFunctionWithState<() => Promise<null>>(
      functionSource('launchSelectedAgent'),
      {
        covenLaunchGate: () => null,
        agentLaunchOptions: () => [
          { id: 'coven-code' },
        ],
        closeAgentPicker: () => undefined,
        spawnAgentThread: async () => null,
        activeProject: () => ({ id: 'project', root: '/repo' }),
        commandInput,
        hidePalette: () => undefined,
        syncComposerChrome: () => undefined,
      },
      { agentPickerIndex: 0, agentLaunchInFlight: false },
    );

    await expect(controller.fn()).resolves.toBeNull();
    expect(commandInput.value).toBe('Keep this draft');
    expect(focused).toBe(0);
  });

  it('surfaces rejected agent launches without leaving an unhandled promise rejection', async () => {
    let focused = 0;
    let status: [string, string] | null = null;
    const commandInput = {
      value: 'Fix the failing tests',
      focus: () => { focused += 1; },
    };
    const controller = compileFunctionWithState<() => Promise<null>>(
      functionSource('launchSelectedAgent'),
      {
        covenLaunchGate: () => null,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI' },
        ],
        closeAgentPicker: () => undefined,
        spawnAgentThread: async () => {
          throw new Error('launch exploded');
        },
        activeProject: () => ({ id: 'project', root: '/repo' }),
        commandInput,
        hidePalette: () => undefined,
        syncComposerChrome: () => undefined,
        setStatus: (message: string, kind: string) => {
          status = [message, kind];
        },
      },
      { agentPickerIndex: 0, agentLaunchInFlight: false },
    );

    await expect(controller.fn()).resolves.toBeNull();
    expect(status).toEqual([
      'Codex CLI failed to start: Error: launch exploded',
      'error',
    ]);
    expect(commandInput.value).toBe('Fix the failing tests');
    expect(focused).toBe(1);
  });

  it('serializes prompt-backed launches until the first PTY startup settles', async () => {
    let resolveLaunch!: (thread: string) => void;
    const pendingLaunch = new Promise<string>((resolve) => {
      resolveLaunch = resolve;
    });
    let spawnCalls = 0;
    let closeCalls = 0;
    const statuses: Array<[string, string]> = [];
    const commandInput = {
      value: 'Fix the failing tests',
      focus: () => undefined,
    };
    const controller = compileFunctionWithState<() => Promise<string | null>>(
      functionSource('launchSelectedAgent'),
      {
        covenLaunchGate: () => null,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI' },
        ],
        closeAgentPicker: () => { closeCalls += 1; },
        spawnAgentThread: () => {
          spawnCalls += 1;
          return pendingLaunch;
        },
        activeProject: () => ({ id: 'project', root: '/repo' }),
        commandInput,
        hidePalette: () => undefined,
        syncComposerChrome: () => undefined,
        setStatus: (message: string, kind: string) => {
          statuses.push([message, kind]);
        },
      },
      { agentPickerIndex: 0, agentLaunchInFlight: false },
    );

    const firstLaunch = controller.fn();
    expect(controller.snapshot().agentLaunchInFlight).toBe(true);

    await expect(controller.fn()).resolves.toBeNull();
    expect(spawnCalls).toBe(1);
    expect(statuses).toEqual([
      ['Wait for the current agent launch to finish', 'warn'],
    ]);
    expect(commandInput.value).toBe('Fix the failing tests');

    resolveLaunch('codex');
    await expect(firstLaunch).resolves.toBe('codex');

    expect(closeCalls).toBe(2);
    expect(commandInput.value).toBe('');
    expect(controller.snapshot().agentLaunchInFlight).toBe(false);
  });

  it('keeps an effect-unknown reservation and blocks a blind retry', async () => {
    const project: PickerProject = { id: 'project', root: '/repo' };
    const worktree = { path: '/repo/worktree' };
    const reservation = { id: 'reserved-thread' };
    const invocations: string[] = [];
    const statuses: Array<[string, string]> = [];
    let recoveryExists = false;
    const dependencies = {
      activeProject: () => project,
      selectedWorktree: () => worktree,
      showTerminalView: async () => true,
      agentLaunchOptions: () => [
        { id: 'codex', label: 'Codex CLI', command: 'coven', args: ['run', 'codex'], kind: 'agent-codex', harness: 'codex' },
      ],
      state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
      setStatus: (message: string, level: string) => { statuses.push([message, level]); },
      COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
      hasCovenLaunchRecovery: () => recoveryExists,
      covenPromptDigest: async () => 'sha256:0f1e2d3c4b5a6978',
      reserveCovenLaunchThread: () => reservation,
      invoke: async (command: string) => {
        invocations.push(command);
        return {
          status: 'effect_unknown',
          message: 'Coven launch outcome is unknown; inspect Coven sessions before retrying',
        };
      },
      covenLaunchOutcome: (result: Record<string, unknown>) =>
        result.status === 'effect_unknown' ? 'recovery_required' : 'failed',
      covenLaunchFailureStatus: (_entry: unknown, result: Record<string, unknown>) =>
        String(result.message),
      markCovenLaunchRecoveryRequired: async () => {
        recoveryExists = true;
      },
      releaseCovenLaunchReservation: () => {
        throw new Error('effect-unknown reservation must not be released');
      },
      acceptCovenLaunchReservation: () => {
        throw new Error('effect-unknown launch must not attach');
      },
    };
    const spawnAgentThread = compileFunction<(
      agentId: string,
      selectedProject?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      dependencies,
    );

    await expect(spawnAgentThread('codex', project, 'Fix it')).resolves.toBe(reservation);
    await expect(spawnAgentThread('codex', project, 'Fix it')).resolves.toBeNull();

    expect(invocations).toEqual(['coven_launch_session']);
    expect(statuses.at(-1)?.[0]).toContain('inspect Coven sessions before retrying');
  });

  it('refuses a launch before creating a reservation while workspace restoration is pending', async () => {
    const createThread = vi.fn(async () => ({ id: 'transient' }));
    const saveWorkspaceNow = vi.fn(async () => true);
    const reserve = compileFunction<(options: object) => Promise<unknown>>(
      functionSource('reserveCovenLaunchThread'),
      { isRestoringWorkspace: true, createThread, saveWorkspaceNow },
    );
    await expect(reserve({})).rejects.toThrow('workspace');
    expect(createThread).not.toHaveBeenCalled();
    expect(saveWorkspaceNow).not.toHaveBeenCalled();
  });

  it('persists the recovery reservation before a launch can be submitted', async () => {
    const events: string[] = [];
    const reservation = { id: 'reserved-thread' };
    const reserveCovenLaunchThread = compileFunction<(
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('reserveCovenLaunchThread'),
      {
        isRestoringWorkspace: false,
        createThread: async () => {
          events.push('reserve');
          return reservation;
        },
        saveWorkspaceNow: async () => {
          events.push('persist');
          return true;
        },
      },
    );

    await expect(reserveCovenLaunchThread({
      project: { id: 'project', root: '/repo' },
      projectRoot: '/repo',
      worktreePath: '/repo/worktree',
      name: 'Codex CLI',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(reservation);

    expect(events).toEqual(['reserve', 'persist']);
  });

  it('only releases a recovery reservation after a definitive pre-effect rejection', async () => {
    const options: Array<Record<string, unknown>> = [];
    const releaseCovenLaunchReservation = compileFunction<(
      thread: Record<string, unknown>,
    ) => Promise<boolean>>(
      functionSource('releaseCovenLaunchReservation'),
      {
        closeThread: async (_id: string, closeOptions: Record<string, unknown>) => {
          options.push(closeOptions);
          return true;
        },
      },
    );

    await expect(releaseCovenLaunchReservation({
      id: 'reserved-thread',
      launch: { launchKind: 'coven-recovery' },
    })).resolves.toBe(true);

    expect(options).toEqual([{
      skipNativeSessionStop: true,
      protectCovenRecovery: false,
    }]);
  });

  it('clears and persists recovery quarantine after canonical reattachment', async () => {
    const statuses: Array<[string, string]> = [];
    const events: string[] = [];
    let saves = 0;
    const thread: Record<string, any> = {
      id: 'accepted-thread',
      projectId: 'project',
      name: 'Codex CLI',
      launch: {
        launchKind: 'coven-attach',
        covenSessionId: 'session-accepted',
        recoveryRequired: true,
      },
    };
    const attachThreadClientAndResolveRecovery = compileFunction<(
      candidate: Record<string, any>,
    ) => Promise<boolean>>(functionSource('attachThreadClientAndResolveRecovery'), {
      attachThreadClient: async () => {
        events.push('attach');
        expect(thread.launch.recoveryRequired).toBe(true);
        return true;
      },
      syncThreadAttentionChrome: () => undefined,
      syncThreadPaneMetadata: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      saveWorkspaceNow: async () => {
        events.push('persist');
        saves += 1;
        return true;
      },
      saveWorkspaceSoon: () => undefined,
      setStatus: (message: string, level: string) => { statuses.push([message, level]); },
    });

    await expect(attachThreadClientAndResolveRecovery(thread)).resolves.toBe(true);

    expect(events).toEqual(['attach', 'persist']);
    expect(thread.launch.recoveryRequired).toBe(false);
    expect(saves).toBe(1);
    expect(statuses.at(-1)).toEqual([
      'Codex CLI Coven recovery resolved after successful reattachment',
      'ok',
    ]);
  });

  it('resolves inspected recovery only through an explicit bypass close', async () => {
    const closeOptions: Array<Record<string, unknown>> = [];
    const statuses: Array<[string, string]> = [];
    const resolveCovenLaunchRecovery = compileFunction<(
      thread: Record<string, any>,
    ) => Promise<boolean>>(functionSource('resolveCovenLaunchRecovery'), {
      isLiveThread: () => true,
      closeThread: async (_id: string, options: Record<string, unknown>) => {
        closeOptions.push(options);
        return true;
      },
      setStatus: (message: string, level: string) => { statuses.push([message, level]); },
    });

    await expect(resolveCovenLaunchRecovery({
      id: 'recovery-thread',
      name: 'Codex CLI',
      launch: { launchKind: 'coven-recovery' },
    })).resolves.toBe(true);

    expect(closeOptions).toEqual([{ protectCovenRecovery: false }]);
    expect(statuses.at(-1)).toEqual([
      'Codex CLI Coven recovery marked resolved after confirmed inspection',
      'ok',
    ]);
  });

  it('does not resolve recovery while the launch outcome is still settling', async () => {
    let closeAttempts = 0;
    const statuses: Array<[string, string]> = [];
    const resolveCovenLaunchRecovery = compileFunction<(
      thread: Record<string, any>,
    ) => Promise<boolean>>(functionSource('resolveCovenLaunchRecovery'), {
      isLiveThread: () => true,
      closeThread: async () => {
        closeAttempts += 1;
        return true;
      },
      setStatus: (message: string, level: string) => { statuses.push([message, level]); },
    });

    await expect(resolveCovenLaunchRecovery({
      id: 'recovery-thread',
      name: 'Codex CLI',
      launch: { launchKind: 'coven-recovery' },
      covenLaunchOutcomeInFlight: Promise.resolve(),
    })).resolves.toBe(false);

    expect(closeAttempts).toBe(0);
    expect(statuses.at(-1)).toEqual([
      'Codex CLI Coven launch is still settling; wait before resolving recovery',
      'warn',
    ]);
  });

  it('releases an unsubmitted reservation when pre-POST persistence fails', async () => {
    const state = { threads: [] as Array<Record<string, any>> };
    let persistenceFails = true;
    const reserveCovenLaunchThread = compileFunction<(
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('reserveCovenLaunchThread'),
      {
        isRestoringWorkspace: false,
        createThread: async () => {
          const reservation = {
            id: `reserved-${state.threads.length + 1}`,
            projectId: 'project',
            worktreePath: '/repo/worktree',
            launch: { launchKind: 'coven-recovery' },
          };
          state.threads.push(reservation);
          return reservation;
        },
        saveWorkspaceNow: async () => {
          if (persistenceFails) throw new Error('disk full');
          return true;
        },
        releaseCovenLaunchReservation: async (thread: Record<string, unknown>) => {
          state.threads = state.threads.filter(candidate => candidate !== thread);
          return true;
        },
      },
    );
    const hasCovenLaunchRecovery = compileFunction<(
      projectId: string,
      worktreePath: string,
    ) => boolean>(
      functionSource('hasCovenLaunchRecovery'),
      { state },
    );
    const options = {
      project: { id: 'project', root: '/repo' },
      projectRoot: '/repo',
      worktreePath: '/repo/worktree',
      name: 'Codex CLI',
      promptDigest: 'sha256:abc',
    };

    await expect(reserveCovenLaunchThread(options)).rejects.toThrow(
      'Coven launch was not submitted because its recovery reservation could not be saved: Error: disk full',
    );
    expect(hasCovenLaunchRecovery('project', '/repo/worktree')).toBe(false);

    persistenceFails = false;
    await expect(reserveCovenLaunchThread(options)).resolves.toBe(state.threads[0]);
    expect(hasCovenLaunchRecovery('project', '/repo/worktree')).toBe(true);
  });

  it('surfaces reservation persistence failure as an explicitly unsubmitted launch', async () => {
    const statuses: Array<[string, string]> = [];
    let postAttempts = 0;
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => ({ id: 'project', root: '/repo' }),
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', harness: 'codex' },
        ],
        state: { env: { coven_path: '/bin/coven' } },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        hasCovenLaunchRecovery: () => false,
        covenPromptDigest: async () => 'sha256:abc',
        reserveCovenLaunchThread: async () => {
          throw new Error(
            'Coven launch was not submitted because its recovery reservation could not be saved: Error: disk full',
          );
        },
        invoke: async () => {
          postAttempts += 1;
          return null;
        },
        covenLaunchOutcome: () => 'failed',
        covenLaunchFailureStatus: () => 'failed',
        markCovenLaunchRecoveryRequired: () => undefined,
        releaseCovenLaunchReservation: () => undefined,
        acceptCovenLaunchReservation: () => undefined,
      },
    );

    await expect(spawnAgentThread('codex', undefined, 'Fix it')).resolves.toBeNull();

    expect(postAttempts).toBe(0);
    expect(statuses.at(-1)).toEqual([
      'Codex CLI launch was not submitted: Error: Coven launch was not submitted because its recovery reservation could not be saved: Error: disk full',
      'error',
    ]);
  });

  it('persists an accepted session identity before creating its native attachment', async () => {
    const events: string[] = [];
    const persistedRecoveryStates: boolean[] = [];
    const thread: Record<string, any> = {
      id: 'reserved-thread',
      projectId: 'project',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => {
          events.push('persist');
          persistedRecoveryStates.push(thread.launch.recoveryRequired === true);
        },
        invoke: async (command: string, args: Record<string, unknown>) => {
          events.push(command);
          expect(args).toMatchObject({
            request: {
              id: 'reserved-thread',
              launchKind: 'coven-attach',
              covenSessionId: 'session-1',
            },
          });
        },
        nativeSessionRequest: (value: Record<string, unknown>) => ({
          id: value.id,
          launchKind: (value.launch as Record<string, unknown>).launchKind,
          covenSessionId: (value.launch as Record<string, unknown>).covenSessionId,
        }),
        attachThreadClient: async () => {
          events.push('attach');
          expect(thread.launch.recoveryRequired).toBe(true);
          return true;
        },
        setStatus: () => undefined,
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    const accepted = await acceptCovenLaunchReservation(thread, {
      sessionId: 'session-1',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    });

    expect(events).toEqual(['persist', 'native_session_create', 'attach', 'persist']);
    expect(persistedRecoveryStates).toEqual([true, false]);
    expect(accepted).toBe(thread);
    expect(thread.launch).toMatchObject({
      launchKind: 'coven-attach',
      covenSessionId: 'session-1',
      promptDigest: 'sha256:abc',
      metricsProvider: 'codex',
      recoveryRequired: false,
    });
  });

  it('keeps an accepted session quarantined when the local client does not attach', async () => {
    const statuses: Array<[string, string]> = [];
    let saves = 0;
    const thread: Record<string, any> = {
      id: 'reserved-thread',
      projectId: 'project',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => { saves += 1; },
        invoke: async () => undefined,
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => false,
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    await expect(acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(thread);

    expect(saves).toBe(1);
    expect(thread).toMatchObject({
      persistentLive: true,
      status: 'failed',
      spawning: false,
      sidebarStatusKey: 'error',
      launch: {
        launchKind: 'coven-attach',
        covenSessionId: 'session-accepted',
        recoveryRequired: true,
      },
    });
    expect(statuses.at(-1)).toEqual([
      'Codex CLI was accepted by Coven but its local attachment did not start; inspect Coven before closing',
      'error',
    ]);
  });

  it('keeps an accepted session quarantined when the local client attachment throws', async () => {
    const statuses: Array<[string, string]> = [];
    const persistedRecoveryStates: boolean[] = [];
    const thread: Record<string, any> = {
      id: 'reserved-thread',
      projectId: 'project',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => {
          persistedRecoveryStates.push(thread.launch.recoveryRequired === true);
        },
        invoke: async () => undefined,
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => {
          expect(thread.launch.recoveryRequired).toBe(true);
          throw new Error('pty attach unavailable');
        },
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    await expect(acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(thread);

    expect(persistedRecoveryStates).toEqual([true]);
    expect(thread).toMatchObject({
      persistentLive: true,
      status: 'failed',
      spawning: false,
      sidebarStatusKey: 'error',
      launch: {
        launchKind: 'coven-attach',
        covenSessionId: 'session-accepted',
        recoveryRequired: true,
      },
    });
    expect(statuses.at(-1)).toEqual([
      'Codex CLI was accepted by Coven but its local attachment did not start: Error: pty attach unavailable; inspect Coven before closing',
      'error',
    ]);
  });

  it('does not create a native attachment after an accepted reservation starts closing', async () => {
    const statuses: Array<[string, string]> = [];
    let finishFirstSave: (() => void) | undefined;
    let nativeAttachmentAttempts = 0;
    const thread: Record<string, any> = {
      id: 'reserved-thread',
      projectId: 'project',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
      closeStarted: false,
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any> | null>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: () => new Promise<void>((resolve) => {
          finishFirstSave = resolve;
        }),
        invoke: async () => {
          nativeAttachmentAttempts += 1;
        },
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => {
          throw new Error('closing reservation must not attach');
        },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    const acceptance = acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    });
    expect(thread.covenLaunchAcceptanceInFlight).toBeInstanceOf(Promise);
    thread.closeStarted = true;
    if (!finishFirstSave) throw new Error('accepted-session save did not start');
    finishFirstSave();

    await expect(acceptance).resolves.toBe(thread);
    expect(nativeAttachmentAttempts).toBe(0);
    expect(thread.covenLaunchAcceptanceInFlight).toBeNull();
    expect(statuses.at(-1)).toEqual([
      'Codex CLI was accepted by Coven after its local reservation was closed; no local attachment was created. Inspect Coven session session-accepted.',
      'error',
    ]);
  });

  it('waits for accepted-session conversion before stopping a closing native session', () => {
    const closeThread = functionSource('closeThread');
    expect(closeThread.indexOf('await covenLaunchAcceptanceInFlight')).toBeLessThan(
      closeThread.indexOf('invoke("native_session_stop"'),
    );
  });

  it('quarantines an accepted session when its first persistence attempt fails', async () => {
    const statuses: Array<[string, string]> = [];
    const writes: string[] = [];
    let saveAttempts = 0;
    const thread = {
      id: 'reserved-thread',
      projectId: 'project',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
      terminalController: {
        write: (value: string) => { writes.push(value); },
      },
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => {
          saveAttempts += 1;
          if (saveAttempts === 1) throw new Error('disk full');
          return true;
        },
        invoke: async () => {
          throw new Error('must not create a native attachment before accepted identity persists');
        },
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => {
          throw new Error('must not attach before accepted identity persists');
        },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    await expect(acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(thread);

    expect(saveAttempts).toBe(2);
    expect(thread).toMatchObject({
      kind: 'coven-attach',
      status: 'failed',
      spawning: false,
      sidebarStatusKey: 'error',
      launch: {
        launchKind: 'coven-attach',
        covenSessionId: 'session-accepted',
        recoveryRequired: true,
      },
    });
    expect(writes.join('')).toContain('Coven session accepted');
    expect(statuses.at(-1)).toEqual([
      'Codex CLI was accepted by Coven but local recovery is required: Error: disk full',
      'error',
    ]);
    const persistableSession = compileFunction<(
      value: Record<string, unknown>,
    ) => Record<string, unknown> | null>(functionSource('persistableSession'), {});
    expect(persistableSession(thread)).toMatchObject({
      launchKind: 'coven-attach',
      covenSessionId: 'session-accepted',
      recoveryRequired: true,
    });
  });

  it('surfaces non-durable recovery when both accepted-session saves fail', async () => {
    const statuses: Array<[string, string]> = [];
    const writes: string[] = [];
    let saveAttempts = 0;
    let nativeAttachmentAttempts = 0;
    const thread = {
      id: 'reserved-thread',
      projectId: 'project',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
      terminalController: {
        write: (value: string) => { writes.push(value); },
      },
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => {
          saveAttempts += 1;
          throw new Error(saveAttempts === 1 ? 'disk full' : 'disk still full');
        },
        invoke: async () => {
          nativeAttachmentAttempts += 1;
        },
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => {
          nativeAttachmentAttempts += 1;
          return false;
        },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    await expect(acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(thread);

    expect(saveAttempts).toBe(2);
    expect(nativeAttachmentAttempts).toBe(0);
    expect(thread.launch).toMatchObject({
      launchKind: 'coven-attach',
      covenSessionId: 'session-accepted',
      recoveryRequired: true,
    });
    expect(writes.join('')).toContain('recovery state is not durable');
    expect(writes.join('')).toContain('inspect Coven before closing');
    expect(statuses.at(-1)).toEqual([
      'Codex CLI was accepted by Coven, but its recovery state is not durable; inspect Coven before closing: Error: disk still full',
      'error',
    ]);
  });

  it('quarantines an accepted session when attachment-failure persistence fails', async () => {
    const statuses: Array<[string, string]> = [];
    const writes: string[] = [];
    let saveAttempts = 0;
    let nativeAttachmentAttempts = 0;
    let clientAttachmentAttempts = 0;
    const thread = {
      id: 'reserved-thread',
      projectId: 'project',
      worktreePath: '/repo/worktree',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
      terminalController: {
        write: (value: string) => { writes.push(value); },
      },
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => {
          saveAttempts += 1;
          if (saveAttempts === 2) throw new Error('attachment recovery save failed');
          return true;
        },
        invoke: async () => {
          nativeAttachmentAttempts += 1;
          throw new Error('tmux unavailable');
        },
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => {
          clientAttachmentAttempts += 1;
          return false;
        },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );
    const hasCovenLaunchRecovery = compileFunction<(
      projectId: string,
      worktreePath: string,
    ) => boolean>(functionSource('hasCovenLaunchRecovery'), { state });

    await expect(acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(thread);

    expect(saveAttempts).toBe(2);
    expect(nativeAttachmentAttempts).toBe(1);
    expect(clientAttachmentAttempts).toBe(0);
    expect(thread.launch).toMatchObject({
      covenSessionId: 'session-accepted',
      recoveryRequired: true,
    });
    expect(hasCovenLaunchRecovery('project', '/repo/worktree')).toBe(true);
    expect(writes.join('')).toContain('recovery state is not durable');
    expect(statuses.at(-1)?.[0]).toContain('inspect Coven before closing');
  });

  it('quarantines an accepted session when final attachment persistence fails', async () => {
    const statuses: Array<[string, string]> = [];
    let saveAttempts = 0;
    let nativeAttachmentAttempts = 0;
    let clientAttachmentAttempts = 0;
    const thread = {
      id: 'reserved-thread',
      projectId: 'project',
      worktreePath: '/repo/worktree',
      name: 'Codex CLI',
      kind: 'coven-recovery',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
      status: 'starting',
      spawning: true,
      terminalController: { write: () => undefined },
    };
    const state = {
      env: { coven_path: '/bin/coven' },
      threads: [thread],
    };
    const acceptCovenLaunchReservation = compileFunction<(
      thread: Record<string, any>,
      options: Record<string, any>,
    ) => Promise<Record<string, any>>>(
      functionSource('acceptCovenLaunchReservation'),
      {
        state,
        saveWorkspaceNow: async () => {
          saveAttempts += 1;
          if (saveAttempts === 2) throw new Error('final attachment save failed');
          return true;
        },
        invoke: async () => {
          nativeAttachmentAttempts += 1;
        },
        nativeSessionRequest: () => ({}),
        attachThreadClient: async () => {
          clientAttachmentAttempts += 1;
          thread.status = 'running';
          thread.spawning = false;
          return true;
        },
        setStatus: (message: string, level: string) => { statuses.push([message, level]); },
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );
    const hasCovenLaunchRecovery = compileFunction<(
      projectId: string,
      worktreePath: string,
    ) => boolean>(functionSource('hasCovenLaunchRecovery'), { state });

    await expect(acceptCovenLaunchReservation(thread, {
      sessionId: 'session-accepted',
      harness: 'codex',
      promptDigest: 'sha256:abc',
    })).resolves.toBe(thread);

    expect(saveAttempts).toBe(3);
    expect(nativeAttachmentAttempts).toBe(1);
    expect(clientAttachmentAttempts).toBe(1);
    expect(thread.launch).toMatchObject({
      covenSessionId: 'session-accepted',
      recoveryRequired: true,
    });
    expect(hasCovenLaunchRecovery('project', '/repo/worktree')).toBe(true);
    expect(statuses.at(-1)?.[0]).toContain(
      'was accepted by Coven but final attachment persistence failed',
    );
  });

  it('does not persist an agent preference and always reselects Coven CLI', () => {
    expect(mainJs).not.toMatch(/localStorage\.(?:getItem|setItem)\([^)]*agent/i);
    expect(functionSource('openAgentPicker')).toContain('agentPickerIndex = 0;');
  });
});
