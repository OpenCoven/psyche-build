import { describe, expect, it, vi } from 'vitest';
import { createDeferred as deferred } from '../utils/deferred.js';
import {
  PsychePanes,
  functionSource,
  compileFunction,
  spawnPtyRuntimeDeps,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('creates a shell only after validating the active project, worktree, and terminal reveal', async () => {
    const calls: string[] = [];
    const visible = deferred<boolean>();
    const project = { id: 'project', root: '/repo' };
    const worktree = { path: '/repo' };
    const acceptedCreate = compileFunction<() => Promise<{ kind: string } | null>>(
      functionSource('createTerminalPane'),
      {
        activeProject: () => {
          calls.push('project');
          return project;
        },
        selectedWorktree: (candidate: { id: string; root: string }) => {
          calls.push(`worktree:${candidate.id}`);
          return worktree;
        },
        showTerminalView: async () => {
          calls.push('show:start');
          const result = await visible.promise;
          calls.push(`show:end:${result}`);
          return result;
        },
        spawnShellThread: (candidate: { id: string; root: string }) => {
          calls.push(`spawn:${candidate.id}`);
          return { kind: 'shell' };
        },
        setStatus: () => {
          calls.push('status');
        },
      },
    );
    const pendingCreate = acceptedCreate();
    await Promise.resolve();
    expect(calls).toEqual(['project', 'worktree:project', 'show:start']);
    visible.resolve(true);
    await expect(pendingCreate).resolves.toEqual({ kind: 'shell' });
    expect(calls).toEqual(['project', 'worktree:project', 'show:start', 'show:end:true', 'spawn:project']);
  });

  it('cancels shell creation when terminal reveal is rejected by dirty-file flow', async () => {
    const calls: string[] = [];
    const createTerminalPane = compileFunction<() => Promise<null>>(
      functionSource('createTerminalPane'),
      {
        activeProject: () => ({ id: 'project', root: '/repo' }),
        selectedWorktree: () => ({ path: '/repo' }),
        showTerminalView: async () => {
          calls.push('show:false');
          return false;
        },
        spawnShellThread: () => {
          calls.push('spawn');
          return { kind: 'wrong' };
        },
        setStatus: () => {
          calls.push('status');
        },
      },
    );

    await expect(createTerminalPane()).resolves.toBeNull();
    expect(calls).toEqual(['show:false']);
  });

  it('warns instead of creating a shell when there is no active project', async () => {
    const calls: string[] = [];
    const createTerminalPane = compileFunction<() => Promise<null>>(
      functionSource('createTerminalPane'),
      {
        activeProject: () => null,
        selectedWorktree: () => {
          calls.push('worktree');
          return { path: '/repo' };
        },
        showTerminalView: async () => {
          calls.push('show');
          return true;
        },
        spawnShellThread: () => {
          calls.push('spawn');
          return { kind: 'wrong' };
        },
        setStatus: (text: string, level: string) => {
          calls.push(`status:${level}:${text}`);
        },
      },
    );

    await expect(createTerminalPane()).resolves.toBeNull();
    expect(calls).toEqual(['status:warn:Open a project before starting a terminal']);
  });

  it('warns instead of creating a shell when no worktree path is available', async () => {
    const calls: string[] = [];
    const createTerminalPane = compileFunction<() => Promise<null>>(
      functionSource('createTerminalPane'),
      {
        activeProject: () => ({ id: 'project', root: '/repo' }),
        selectedWorktree: () => ({ branch: 'main' }),
        showTerminalView: async () => {
          calls.push('show');
          return true;
        },
        spawnShellThread: () => {
          calls.push('spawn');
          return { kind: 'wrong' };
        },
        setStatus: (text: string, level: string) => {
          calls.push(`status:${level}:${text}`);
        },
      },
    );

    await expect(createTerminalPane()).resolves.toBeNull();
    expect(calls).toEqual(['status:warn:Select an available worktree before starting a terminal']);
  });

  it('cancels a queued PTY start when the thread closes before animation frame', async () => {
    const project = { id: 'project', root: '/repo' };
    const state = { threads: [] as Array<Record<string, unknown>>, activeThreadId: null as string | null };
    let frame: (() => void) | null = null;
    let starts = 0;
    let stops = 0;
    let disposed = 0;
    const isLiveThread = (thread: Record<string, unknown>) =>
      state.threads.includes(thread) && thread.closing !== true;
    const createThread = compileFunction<(options: Record<string, unknown>) => Promise<Record<string, unknown>>>(
      functionSource('createThread'),
      {
        makeThreadId: () => 'thread-a',
        activeProject: () => project,
        activeWorkspaceRoot: () => project.root,
        preparePanePlacement: () => ({ key: 'layout', value: {} }),
        setStatus: () => undefined,
        commitPanePlacement: () => undefined,
        state,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: (thread: Record<string, unknown>) => {
          thread.fit = { fit: () => undefined };
          thread.term = { dispose: () => undefined };
          thread.terminalController = { dispose: () => { disposed += 1; } };
        },
        focusThread: () => undefined,
        requestAnimationFrame: (callback: () => void) => { frame = callback; },
        isLiveThread,
        spawnPty: () => { starts += 1; },
      },
    );
    const thread = await createThread({ project, command: '/bin/zsh' });
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      findThread: () => thread,
      detachThreadPane: () => null,
      retainFileFocusAfterThreadRemoval: () => false,
      stopThreadPty: () => { stops += 1; return Promise.resolve(true); },
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: () => project,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => undefined,
    });
    await expect(closeThread('thread-a')).resolves.toBe(true);
    expect(frame).not.toBeNull();
    (frame as unknown as () => void)();
    expect(starts).toBe(0);
    expect(stops).toBe(1);
    expect(disposed).toBe(1);
    expect(state.threads).toEqual([]);
    expect(thread.closing).toBe(true);
  });

  it('stops a remotely started PTY when close wins the in-flight start race', async () => {
    const start = deferred<void>();
    const project = { id: 'project' };
    let controllerDisposals = 0;
    const thread = {
      id: 'thread-a', projectId: project.id, worktreePath: '/repo',
      launch: {
        command: '/bin/zsh', args: [], env: {}, projectRoot: '/repo', cwd: '/repo',
        launchKind: null, covenSessionId: null,
      },
      status: 'starting', spawning: true,
      closing: false, closeStarted: false, startInFlight: false,
      stopRequested: false, ptyStarted: false, term: null, fit: null,
      terminalController: {
        prepareForPtyStart: () => 1,
        restoreAfterFailedPtyStart: () => undefined,
        adoptRunningPty: () => Promise.resolve(false),
        markPtyStarted: () => Promise.resolve(false),
        stopPtyDelivery: () => undefined,
        dispose: () => { controllerDisposals += 1; },
      },
    };
    const state = { threads: [thread], activeThreadId: thread.id };
    let stopCalls = 0;
    const invoke = (command: string) => {
      if (command === 'pty_start') return start.promise;
      if (command === 'pty_stop') stopCalls += 1;
      return Promise.resolve();
    };
    const isLiveThread = (candidate: typeof thread) =>
      state.threads.includes(candidate) && !candidate.closing;
    const stopThreadPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('stopThreadPty'), { invoke },
    );
    const spawnPty = compileFunction<(value: typeof thread) => Promise<boolean>>(
      functionSource('spawnPty'),
      {
        ...spawnPtyRuntimeDeps,
        invoke,
        isLiveThread,
        syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        state,
        setProjectStatus: () => undefined,
        findProject: () => project,
        setStatus: () => undefined,
        stopThreadPty,
      },
    );
    const starting = spawnPty(thread);
    expect(thread.startInFlight).toBe(true);
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      findThread: () => thread,
      detachThreadPane: () => null,
      retainFileFocusAfterThreadRemoval: () => false,
      stopThreadPty,
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: () => project,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => undefined,
    });
    await expect(closeThread(thread.id)).resolves.toBe(true);
    start.resolve();
    await expect(starting).resolves.toBe(false);
    expect(stopCalls).toBe(1);
    expect(controllerDisposals).toBe(1);
    expect(thread.status).toBe('starting');
    expect(thread.startInFlight).toBe(false);
    expect(state.threads).toEqual([]);
  });

  it('retains file focus when closing the active underlying pane', async () => {
    const project = {
      id: 'project',
      lastActiveThreadId: 'thread-a',
      selectedWorktreePath: '/repo',
    };
    const threadA = {
      id: 'thread-a',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo',
      closeStarted: false,
      closing: false,
      startInFlight: false,
      term: { dispose: () => undefined },
    };
    const threadB = {
      id: 'thread-b',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo-next',
      closeStarted: false,
      closing: false,
      startInFlight: false,
      term: { dispose: () => undefined },
    };
    const state = {
      threads: [threadA, threadB],
      activeThreadId: threadA.id as string | null,
      activeFileId: 'file-a',
    };
    const fileFocus = { returnThreadId: threadA.id as string | null };
    const retainFileFocusAfterThreadRemoval = compileFunction<
      (removedThreadId: string, nextThreadId: string | null, projectId: string | null) => boolean
    >(functionSource('retainFileFocusAfterThreadRemoval'), {
      state,
      fileFocus,
      findProject: (id: string) => (id === project.id ? project : null),
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      filesPaneHasCanvasFocus: () => true,
    });
    let renders = 0;
    let focused = 0;
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      detachThreadPane: () => threadB.id,
      retainFileFocusAfterThreadRemoval,
      pendingDataBuffers: new Map(),
      stopThreadPty: () => Promise.resolve(true),
      state,
      fileFocus,
      renderPaneWorkspace: () => { renders += 1; },
      setProjectStatus: () => undefined,
      findProject: () => project,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => { focused += 1; },
    });

    await expect(closeThread(threadA.id)).resolves.toBe(true);
    expect(focused).toBe(0);
    expect(state.activeFileId).toBe('file-a');
    expect(state.activeThreadId).toBe(threadB.id);
    expect(fileFocus.returnThreadId).toBe(threadB.id);
    expect(project.lastActiveThreadId).toBe(threadB.id);
    expect(project.selectedWorktreePath).toBe(threadB.worktreePath);
    expect(renders).toBe(1);
    expect(state.threads).toEqual([threadB]);
  });

  it('retains file focus when hiding the active underlying pane', () => {
    const project = {
      id: 'project',
      lastActiveThreadId: 'thread-a',
      selectedWorktreePath: '/repo',
    };
    const threadA = {
      id: 'thread-a',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo',
      hidden: false,
    };
    const threadB = {
      id: 'thread-b',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo-next',
      hidden: false,
    };
    const state = {
      threads: [threadA, threadB],
      activeThreadId: threadA.id as string | null,
      activeFileId: 'file-a',
    };
    const fileFocus = { returnThreadId: threadA.id as string | null };
    const retainFileFocusAfterThreadRemoval = compileFunction<
      (removedThreadId: string, nextThreadId: string | null, projectId: string | null) => boolean
    >(functionSource('retainFileFocusAfterThreadRemoval'), {
      state,
      fileFocus,
      findProject: (id: string) => (id === project.id ? project : null),
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      filesPaneHasCanvasFocus: () => true,
    });
    let renders = 0;
    let focused = 0;
    const hideThread = compileFunction<(id: string) => boolean>(functionSource('hideThread'), {
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      detachThreadPane: () => threadB.id,
      retainFileFocusAfterThreadRemoval,
      state,
      fileFocus,
      focusThread: () => { focused += 1; },
      renderPaneWorkspace: () => { renders += 1; },
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
    });

    expect(hideThread(threadA.id)).toBe(true);
    expect(focused).toBe(0);
    expect(state.activeFileId).toBe('file-a');
    expect(state.activeThreadId).toBe(threadB.id);
    expect(fileFocus.returnThreadId).toBe(threadB.id);
    expect(project.lastActiveThreadId).toBe(threadB.id);
    expect(project.selectedWorktreePath).toBe(threadB.worktreePath);
    expect(threadA.hidden).toBe(true);
    expect(renders).toBe(1);
  });

  it('focuses the next live terminal when closing a terminal with a file still selected', async () => {
    const project = { id: 'project', lastActiveThreadId: 'thread-a', selectedWorktreePath: '/repo' };
    const threadA = {
      id: 'thread-a', kind: 'shell', projectId: project.id, worktreePath: '/repo',
      closeStarted: false, closing: false, startInFlight: false,
      metricsGeneration: 0, metricsRefreshTimer: 0, term: { dispose: () => undefined },
    };
    const threadB = {
      id: 'thread-b', kind: 'shell', projectId: project.id, worktreePath: '/repo',
      closeStarted: false, closing: false, startInFlight: false,
      metricsGeneration: 0, metricsRefreshTimer: 0, term: { dispose: () => undefined },
    };
    const state = {
      threads: [threadA, threadB], activeThreadId: threadA.id as string | null,
      activeFileId: 'file-a',
    };
    const retainFileFocusAfterThreadRemoval = compileFunction<
      (removedThreadId: string, nextThreadId: string | null, projectId: string) => boolean
    >(functionSource('retainFileFocusAfterThreadRemoval'), {
      state,
      filesPaneHasCanvasFocus: () => false,
      fileFocus: { returnThreadId: threadA.id },
      filesPanes: new Map(),
      findProject: () => project,
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
    });
    const focused: string[] = [];
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      detachThreadPane: () => 'files-pane',
      retainFileFocusAfterThreadRemoval,
      canvasThreadIds: () => [threadB.id],
      canvasSurfaceById: () => ({ id: 'files-pane', kind: 'files' }),
      pendingDataBuffers: new Map(),
      stopThreadPty: () => Promise.resolve(true),
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: () => project,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: (id: string) => { focused.push(id); return true; },
      resolvePaneFocusSuccessor: () => threadB.id,
    });

    await expect(closeThread(threadA.id)).resolves.toBe(true);
    expect(focused).toEqual([threadB.id]);
    expect(state.activeThreadId).toBeNull();
  });

  it('focuses the next live terminal when hiding a terminal with a file still selected', () => {
    const threadA = {
      id: 'thread-a', kind: 'shell', projectId: 'project', worktreePath: '/repo',
      hidden: false, metricsGeneration: 0, metricsRefreshTimer: 0,
    };
    const threadB = {
      id: 'thread-b', kind: 'shell', projectId: 'project', worktreePath: '/repo',
      hidden: false, metricsGeneration: 0, metricsRefreshTimer: 0,
    };
    const state = {
      threads: [threadA, threadB], activeThreadId: threadA.id as string | null,
      activeFileId: 'file-a',
    };
    const retainFileFocusAfterThreadRemoval = compileFunction<
      (removedThreadId: string, nextThreadId: string | null, projectId: string) => boolean
    >(functionSource('retainFileFocusAfterThreadRemoval'), {
      state,
      filesPaneHasCanvasFocus: () => false,
      fileFocus: { returnThreadId: threadA.id },
      filesPanes: new Map(),
      findProject: () => null,
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
    });
    const focused: string[] = [];
    const hideThread = compileFunction<(id: string) => boolean>(functionSource('hideThread'), {
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      detachThreadPane: () => 'files-pane',
      retainFileFocusAfterThreadRemoval,
      canvasThreadIds: () => [threadB.id],
      state,
      focusThread: (id: string) => { focused.push(id); return true; },
      resolvePaneFocusSuccessor: () => threadB.id,
      renderPaneWorkspace: () => undefined,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
    });

    expect(hideThread(threadA.id)).toBe(true);
    expect(focused).toEqual([threadB.id]);
    expect(state.activeThreadId).toBeNull();
  });

  it('clears file-focus project metadata when there is no replacement pane', async () => {
    const project = {
      id: 'project',
      lastActiveThreadId: 'thread-a',
      selectedWorktreePath: '/repo',
    };
    const threadA = {
      id: 'thread-a',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo',
      closeStarted: false,
      closing: false,
      startInFlight: false,
      term: { dispose: () => undefined },
    };
    const state = {
      threads: [threadA],
      activeThreadId: threadA.id as string | null,
      activeFileId: 'file-a',
    };
    const fileFocus = { returnThreadId: threadA.id as string | null };
    const retainFileFocusAfterThreadRemoval = compileFunction<
      (removedThreadId: string, nextThreadId: string | null, projectId: string | null) => boolean
    >(functionSource('retainFileFocusAfterThreadRemoval'), {
      state,
      fileFocus,
      findProject: (id: string) => (id === project.id ? project : null),
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      filesPaneHasCanvasFocus: () => true,
    });
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
      detachThreadPane: () => null,
      retainFileFocusAfterThreadRemoval,
      pendingDataBuffers: new Map(),
      stopThreadPty: () => Promise.resolve(true),
      state,
      renderPaneWorkspace: () => undefined,
      setProjectStatus: () => undefined,
      findProject: (id: string) => (id === project.id ? project : null),
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      focusThread: () => undefined,
    });

    await expect(closeThread(threadA.id)).resolves.toBe(true);
    expect(state.activeThreadId).toBeNull();
    expect(fileFocus.returnThreadId).toBeNull();
    expect(project.lastActiveThreadId).toBeNull();
    expect(project.selectedWorktreePath).toBe('/repo');
  });

  it('cancels shell creation when project teardown starts during terminal reveal', async () => {
    const visible = deferred<boolean>();
    const project = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
      closing: false,
    };
    const statuses: Array<[string, string]> = [];
    let spawnAttempts = 0;
    const createTerminalPane = compileFunction<() => Promise<null>>(
      functionSource('createTerminalPane'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo' }),
        showTerminalView: () => visible.promise,
        spawnShellThread: () => {
          spawnAttempts += 1;
          return { kind: 'shell' };
        },
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
      },
    );

    const pending = createTerminalPane();
    await Promise.resolve();
    project.closing = true;
    visible.resolve(true);

    await expect(pending).resolves.toBeNull();
    expect(spawnAttempts).toBe(0);
    expect(statuses.at(-1)).toEqual([
      'Repo is closing; wait before starting a terminal',
      'warn',
    ]);
  });

  /** Two sessions created at once, in a layout that fits `capacity` panes. */
  async function createTwoAtOnce(capacity: number) {
    const project = { id: 'project', root: '/repo', collapsed: false };
    const state = {
      threads: [] as Array<{ id: string; hidden?: boolean }>, startingThreads: [] as unknown[],
    };
    const showPanePlacementWarning = vi.fn();
    const saved: string[][] = [];
    const paneLayouts = new Map<string, { root: unknown }>();
    const native = [deferred<void>(), deferred<void>()];
    let ids = 0;
    let nodes = 0;
    const createThread = compileFunction<(options: object) => Promise<unknown>>(
      functionSource('createThread'),
      {
        state,
        makeThreadId: () => `thread-${(ids += 1)}`,
        preparePanePlacement: compileFunction(functionSource('preparePanePlacement'), {
          PsychePanes: {
            ...PsychePanes,
            canFit: (tree: unknown) => PsychePanes.leafIds(tree).length <= capacity,
          },
          paneLayouts,
          PANE_MINIMUMS: { width: 1, height: 1 },
          paneLayoutKey: () => 'layout',
          nextPaneId: (kind: string) => `${kind}-${(nodes += 1)}`,
          measuredTerminalHost: () => ({ width: 4_000, height: 4_000 }),
          browserDockId: () => null,
          paneAnchor: (layout: { root: unknown }) => ({
            leafId: PsychePanes.leafIds(layout.root)[0], docked: false,
          }),
        }),
        commitPanePlacement: (placement: { key: string; value: { root: unknown } }) => {
          paneLayouts.set(placement.key, placement.value);
        },
        createNativeSessionForThread: (thread: { id: string }) =>
          native[Number(thread.id.slice(-1)) - 1].promise,
        setStatus: () => undefined,
        showPanePlacementWarning,
        saveWorkspaceSoon: () => saved.push(state.threads.map((thread) => thread.id)),
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        mountTerminal: () => undefined,
        focusThread: () => undefined,
        requestAnimationFrame: () => 0,
      },
    );
    const options = { project, launchKind: 'shell', command: 'zsh', worktreePath: '/repo' };
    const created = [createThread(options), createThread(options)];
    native.forEach((session) => session.resolve());
    await Promise.all(created);

    const { root } = paneLayouts.get('layout')!;
    const placed = PsychePanes.leafIds(root)
      .map((id: string) => PsychePanes.findLeafById(root, id).threadId);
    return { placed: placed.sort(), state, saved, showPanePlacementWarning };
  }

  it('keeps both panes on the canvas when two sessions are created at once', async () => {
    const { placed } = await createTwoAtOnce(2);
    expect(placed).toEqual(['thread-1', 'thread-2']);
  });

  it('hides a session whose place was taken while it started', async () => {
    const { placed, state, saved, showPanePlacementWarning } = await createTwoAtOnce(1);
    expect(placed).toEqual(['thread-1']);
    expect(state.threads.map((thread) => [thread.id, thread.hidden === true])).toEqual([
      ['thread-1', false], ['thread-2', true],
    ]);
    expect(showPanePlacementWarning).toHaveBeenCalledWith(expect.stringContaining('hidden'));
    // Focusing a pane saves the workspace, and a hidden one is not focused.
    expect(saved.at(-1)).toEqual(['thread-1', 'thread-2']);
  });
});
