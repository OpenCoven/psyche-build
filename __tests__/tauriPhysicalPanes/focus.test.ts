import { describe, expect, it, vi } from 'vitest';
import {
  mainJs,
  PsychePanes,
  functionSource,
  renderPaneWorkspaceCalls,
  compileFunction,
  FakeMinimapElement,
  type FocusReportPolicy,
  type PaneFocusThread,
  type PaneFocusLayout,
  compileFocusTokenRuntime,
  createPaneFocusHarness,
  createMinimapFocusHarness,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('classifies every pane workspace render by caller intent', () => {
    const transitionOnly = [
      'activateProjectWorktree',
      'setActiveProject',
      'mountToolPane',
      'mountBrowserPane',
      'mountTerminal',
      'reopenThread',
      'hideFilesPane',
      'reopenFilesPane',
      'returnFromFileFocus',
      'revealFileForDecision',
      'closeFileTab',
    ];
    for (const name of transitionOnly) {
      expect(renderPaneWorkspaceCalls(name), name).toEqual([
        'renderPaneWorkspace({ preserveTerminalFocus: false });',
      ]);
    }
    expect(renderPaneWorkspaceCalls('removeProject')).toEqual([
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
    ]);

    const preserveOnly = [
      'movePaneTo',
      'schedulePaneTreeLayout',
      'cyclePaneSpan',
      'togglePaneMaximize',
      'exitPaneMaximize',
      'refreshSidebar',
      'removeFilesPaneNow',
      'activateFileTabNow',
    ];
    for (const name of preserveOnly) {
      expect(renderPaneWorkspaceCalls(name), name).toEqual([
        'renderPaneWorkspace();',
      ]);
    }

    expect(renderPaneWorkspaceCalls('focusThread')).toEqual([
      'renderPaneWorkspace({ focusTargetThread: thread });',
    ]);
    expect(renderPaneWorkspaceCalls('closeToolPane')).toEqual([]);
    expect(renderPaneWorkspaceCalls('closeThread')).toEqual([
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
      'renderPaneWorkspace();',
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
      'renderPaneWorkspace();',
    ]);
    expect(renderPaneWorkspaceCalls('hideThread')).toEqual([
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
      'renderPaneWorkspace();',
    ]);

    const expectedCallCount =
      transitionOnly.length + preserveOnly.length + 2 + 1 + 5 + 2 + 1 + 1 + 2;
    expect((mainJs.match(/renderPaneWorkspace\(/g) || []).length - 1).toBe(
      expectedCallCount,
    );

    const createThread = functionSource('createThread');
    expect(createThread.indexOf('mountTerminal(thread)')).toBeLessThan(
      createThread.indexOf('refreshSidebar()'),
    );
    expect(functionSource('removeProject')).toMatch(
      /threadIds\.map\(function \(threadId\) \{[\s\S]*var preserveTerminalFocus = state\.activeProjectId !== id;[\s\S]*closeThread\(threadId, \{\s*focus: false,\s*preserveTerminalFocus: preserveTerminalFocus,\s*protectCovenRecovery: true,\s*persist: false,\s*\}\)/,
    );
  });

  it('uses exact one-shot focus report tokens with independent identities', () => {
    const runtime = compileFocusTokenRuntime();
    const thread: PaneFocusThread = {
      id: 'thread-token',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: null,
      host: null,
      term: null,
    };

    expect(runtime.isTerminalFocusReport('\x1b[I')).toBe(true);
    expect(runtime.isTerminalFocusReport('\x1b[O')).toBe(true);
    expect(runtime.isTerminalFocusReport('\x1b[I\x1b[O')).toBe(false);
    expect(runtime.isTerminalFocusReport('\x1b[Iordinary text')).toBe(false);
    expect(runtime.isTerminalFocusReport(new Uint8Array([0x1b, 0x5b, 0x49]))).toBe(false);
    expect(runtime.shouldSuppressTerminalData(thread, '\x1b[I')).toBe(false);

    runtime.withTerminalFocusReportToken(thread, '\x1b[O', 'suppress', () => {
      expect(runtime.shouldSuppressTerminalData(thread, '\x1b[O')).toBe(true);
      expect(runtime.shouldSuppressTerminalData(thread, '\x1b[O')).toBe(false);
    });

    runtime.withTerminalFocusReportToken(thread, '\x1b[I', 'suppress', () => {
      expect(runtime.shouldSuppressTerminalData(thread, '\x1b[Iordinary text')).toBe(false);
      expect(runtime.shouldSuppressTerminalData(thread, '\x1b[I\x1b[O')).toBe(false);
      expect(runtime.shouldSuppressTerminalData(thread, '\x1b[I')).toBe(true);
    });

    runtime.withTerminalFocusReportToken(thread, '\x1b[I', 'suppress', () => {
      runtime.withTerminalFocusReportToken(thread, '\x1b[I', 'allow', () => {
        expect(runtime.shouldSuppressTerminalData(thread, '\x1b[I')).toBe(false);
      });
      expect(runtime.shouldSuppressTerminalData(thread, '\x1b[I')).toBe(true);
    });

    const suppress = runtime.beginTerminalFocusReportToken(
      thread, '\x1b[O', 'suppress',
    );
    const allow = runtime.beginTerminalFocusReportToken(thread, '\x1b[O', 'allow');
    runtime.clearTerminalFocusReportToken(thread, suppress);
    expect(thread.internalFocusReportTokens).toEqual([allow]);
    expect(runtime.shouldSuppressTerminalData(thread, '\x1b[O')).toBe(false);
    expect(thread.internalFocusReportTokens).toBeUndefined();

    expect(runtime.withTerminalFocusReportToken(
      thread, '\x1b[I', 'suppress', () => 42,
    )).toBe(42);
    expect(thread.internalFocusReportTokens).toBeUndefined();
    expect(runtime.shouldSuppressTerminalData(thread, '\x1b[I')).toBe(false);

    const actionError = new Error('focus failed');
    expect(() => runtime.withTerminalFocusReportToken(
      thread,
      '\x1b[I',
      'allow',
      () => { throw actionError; },
    )).toThrow(actionError);
    expect(thread.internalFocusReportTokens).toBeUndefined();
  });

  it('checks focus report tokens before writing xterm input to the PTY', () => {
    const mountTerminal = functionSource('mountTerminal');
    expect(mountTerminal).toMatch(
      /onData: function \(data\) \{\s*routeTerminalData\(thread, data\);\s*\}/,
    );
  });

  it('skips pure rerender focus restoration while the terminal canvas is hidden', () => {
    const thread: PaneFocusThread = {
      id: 'thread-hidden-restore',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-hidden-restore' },
      host: { contains: () => false },
      term: { blur: () => undefined, focus: () => { throw new Error('unexpected focus'); } },
    };
    const queued: Array<() => void> = [];
    let tokenCalls = 0;
    let focusCalls = 0;
    const terminalHost = {
      hidden: false,
      contains: () => true,
    };
    const restoreRenderedTerminalFocus = compileFunction<(
      target: PaneFocusThread | null,
    ) => void>(functionSource('restoreRenderedTerminalFocus'), {
      document: { activeElement: null },
      requestAnimationFrame(callback: () => void) {
        queued.push(callback);
      },
      isLiveThread: () => true,
      state: { activeThreadId: thread.id },
      terminalHost,
      withTerminalFocusReportToken: (
        _target: PaneFocusThread | null,
        _report: string,
        _policy: FocusReportPolicy,
        action: () => void,
      ) => {
        tokenCalls += 1;
        return action();
      },
    });
    thread.term = { blur: () => undefined, focus: () => { focusCalls += 1; } };

    restoreRenderedTerminalFocus(thread);
    expect(queued).toHaveLength(1);

    terminalHost.hidden = true;
    queued.shift()?.();

    expect(focusCalls).toBe(0);
    expect(tokenCalls).toBe(0);
    expect(thread.internalFocusReportTokens).toBeUndefined();
  });

  it.each([
    ['takes', null, 1],
    ['leaves', { surface: 'sidebar' }, 0],
  ])('%s the keyboard when a pane is focused, unless a name is being typed', async (_, editing, calls) => {
    const focus = vi.fn();
    const pane = { id: 'pane-target' };
    const target: PaneFocusThread = {
      id: 'thread-target', kind: 'shell', projectId: 'project-a', worktreePath: '/repo',
      status: 'running', pane, host: { contains: () => false },
      term: { blur: () => undefined, focus },
    };
    const harness = createPaneFocusHarness([target], 'other', null, null, editing);
    await harness.focusThread('thread-target');
    while (harness.queued.length) harness.queued.shift()?.();
    expect(harness.state.activeThreadId).toBe('thread-target');
    expect(focus).toHaveBeenCalledTimes(calls);
  });

  it.each(['rerender', 'activation'])('respects review focus acquired after %s', async route => {
    const focus = vi.fn();
    const input = { id: 'terminal' };
    const thread: PaneFocusThread = {
      id: 'a', kind: 'shell', projectId: 'project-a', worktreePath: '/repo',
      status: 'running', pane: { id: 'pane-a' }, host: { contains: node => node === input },
      term: { blur: () => undefined, focus },
    };
    const harness = createPaneFocusHarness([thread], 'a', input);
    if (route === 'activation') await harness.focusThread('a');
    else harness.renderPaneWorkspace();
    expect(harness.queued.length).toBeGreaterThan(0);
    harness.documentRef.activeElement = { id: 'review', closest: () => ({}) };
    while (harness.queued.length) harness.queued.shift()?.();
    expect(focus).not.toHaveBeenCalled();
  });

  it('suppresses only the synchronous blur and focus reports during a pure rerender', () => {
    const activeElement = { id: 'active-source' };
    const pane = { id: 'pane-source' };
    const thread: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane,
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const harness = createPaneFocusHarness([thread], thread.id, activeElement);
    const events: string[] = [];
    thread.term = {
      blur: () => {
        events.push(`blur:${harness.shouldSuppressTerminalData(thread, '\x1b[O')}`);
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        events.push(`focus:${harness.shouldSuppressTerminalData(thread, '\x1b[I')}`);
        harness.documentRef.activeElement = activeElement;
      },
    };
    harness.terminalHost.replaceChildren = () => {
      events.push('replace');
    };

    harness.renderPaneWorkspace();
    expect(events).toEqual(['blur:true', 'replace']);
    expect(harness.shouldSuppressTerminalData(thread, '\x1b[O')).toBe(false);
    expect(thread.internalFocusReportTokens).toBeUndefined();
    expect(harness.queued).toHaveLength(1);

    harness.queued.shift()?.();
    expect(events).toEqual(['blur:true', 'replace', 'focus:true']);
    expect(harness.shouldSuppressTerminalData(thread, '\x1b[O')).toBe(false);
    expect(harness.shouldSuppressTerminalData(thread, '\x1b[I')).toBe(false);
    expect(thread.internalFocusReportTokens).toBeUndefined();
  });

  it('keeps refreshSidebar focus-preserving across its workspace rerender', () => {
    const activeElement = { id: 'refresh-source' };
    const thread: PaneFocusThread = {
      id: 'thread-refresh',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-refresh' },
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const harness = createPaneFocusHarness([thread], thread.id, activeElement);
    const reports: Array<[string, boolean]> = [];
    thread.term = {
      blur: () => {
        reports.push([
          'source-out',
          harness.shouldSuppressTerminalData(thread, '\x1b[O'),
        ]);
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        reports.push([
          'source-in',
          harness.shouldSuppressTerminalData(thread, '\x1b[I'),
        ]);
        harness.documentRef.activeElement = activeElement;
      },
    };
    const refreshSidebar = compileFunction<() => void>(
      functionSource('refreshSidebar'),
      {
        refreshTabs: () => undefined,
        renderSessionList: () => undefined,
        renderWorkspaceTitle: () => undefined,
        renderPaneWorkspace: harness.renderPaneWorkspace,
        syncComposerChrome: () => undefined,
        syncDaemonStatus: () => undefined,
        syncSessionListScroll: () => undefined,
      },
    );

    refreshSidebar();
    expect(reports).toEqual([['source-out', true]]);
    expect(harness.queued).toHaveLength(1);

    harness.queued.shift()?.();
    expect(reports).toEqual([
      ['source-out', true],
      ['source-in', true],
    ]);
    expect(thread.internalFocusReportTokens).toBeUndefined();
  });

  it('allows source focus-out before creating and explicitly focusing a new pane', async () => {
    const sourceElement = { id: 'creation-source' };
    const targetElement = { id: 'creation-target' };
    const source: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-source' },
      host: { contains: (node: unknown) => node === sourceElement },
      term: null,
    };
    const harness = createPaneFocusHarness([source], source.id, sourceElement);
    const reports: Array<[string, boolean]> = [];
    let sourceFocusCalls = 0;
    let target: PaneFocusThread | null = null;
    source.term = {
      blur: () => {
        reports.push([
          'source-out',
          harness.shouldSuppressTerminalData(source, '\x1b[O'),
        ]);
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        sourceFocusCalls += 1;
        harness.documentRef.activeElement = sourceElement;
      },
    };

    const createThread = compileFunction<(
      options: Record<string, unknown>,
    ) => Promise<PaneFocusThread | null>>(functionSource('createThread'), {
      makeThreadId: () => 'thread-target',
      activeProject: () => harness.project,
      activeWorkspaceRoot: () => '/repo',
      preparePanePlacement: () => ({ key: 'layout', value: {} }),
      commitPanePlacement: () => undefined,
      setStatus: () => undefined,
      state: harness.state,
      refreshSidebar: () => harness.renderPaneWorkspace(),
      refreshTabs: () => undefined,
      mountTerminal: (thread: PaneFocusThread) => {
        target = thread;
        const pane = { id: 'pane-target' };
        thread.pane = pane;
        thread.host = { contains: (node: unknown) => node === targetElement };
        thread.term = {
          blur: () => undefined,
          focus: () => {
            reports.push([
              'target-in',
              harness.shouldSuppressTerminalData(thread, '\x1b[I'),
            ]);
            harness.documentRef.activeElement = targetElement;
          },
        };
        thread.terminalController = {
          blur: () => thread.term?.blur(),
          focus: () => thread.term?.focus(),
          dispose: () => thread.term?.dispose?.(),
        };
        harness.attachedPanes.add(pane);
        harness.renderPaneWorkspace({ preserveTerminalFocus: false });
      },
      focusThread: harness.focusThread,
      requestAnimationFrame: (callback: () => void) => {
        harness.queued.push(callback);
        return harness.queued.length;
      },
      isLiveThread: (thread: PaneFocusThread) => (
        !thread.closing && harness.state.threads.includes(thread)
      ),
      spawnPty: () => undefined,
    });

    await expect(createThread({
      project: harness.project,
      command: '/bin/zsh',
      name: 'New pane',
    })).resolves.toBe(target);
    await Promise.resolve();
    await Promise.resolve();
    while (harness.queued.length) harness.queued.shift()?.();

    expect(reports).toEqual([
      ['source-out', false],
      ['target-in', false],
    ]);
    expect(sourceFocusCalls).toBe(0);
    expect(harness.state.activeThreadId).toBe('thread-target');
    expect(source.internalFocusReportTokens).toBeUndefined();
    const createdTarget = target as PaneFocusThread | null;
    expect(createdTarget).not.toBeNull();
    expect(createdTarget?.internalFocusReportTokens).toBeUndefined();
  });

  it('explicitly blurs the focused source and allows both switch reports', async () => {
    const activeElement = { id: 'active-source' };
    const source: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-source' },
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-target',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-target' },
      host: { contains: () => false },
      term: null,
    };
    const harness = createPaneFocusHarness([source, target], source.id, activeElement);
    const events: string[] = [];
    const reports: Array<[string, boolean]> = [];
    source.term = {
      blur: () => {
        events.push(`blur:${harness.state.activeThreadId}`);
        reports.push([
          'source-out',
          harness.shouldSuppressTerminalData(source, '\x1b[O'),
        ]);
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        events.push('unexpected-source-focus');
      },
    };
    target.term = {
      blur: () => {
        events.push('unexpected-target-blur');
      },
      focus: () => {
        events.push('focus:thread-target');
        reports.push([
          'target-in',
          harness.shouldSuppressTerminalData(target, '\x1b[I'),
        ]);
      },
    };
    harness.terminalHost.replaceChildren = () => {
      events.push(`replace:${harness.state.activeThreadId}`);
    };

    await expect(harness.focusThread(target.id)).resolves.toBe(true);
    expect(events).toEqual([
      'blur:thread-source',
      'replace:thread-target',
    ]);
    expect(reports).toEqual([['source-out', false]]);
    expect(harness.shouldSuppressTerminalData(source, '\x1b[O')).toBe(false);
    expect(harness.queued).toHaveLength(1);

    harness.queued.shift()?.();
    expect(events).toEqual([
      'blur:thread-source',
      'replace:thread-target',
      'focus:thread-target',
    ]);
    expect(reports).toEqual([
      ['source-out', false],
      ['target-in', false],
    ]);
    expect(source.internalFocusReportTokens).toBeUndefined();
    expect(target.internalFocusReportTokens).toBeUndefined();
  });

  it('switches fullscreen selection to the target pane and leaves tiled layouts unchanged', async () => {
    const source: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-source' },
      host: { contains: () => false },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-target',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-target' },
      host: { contains: () => false },
      term: null,
    };
    const sourceLeaf = PsychePanes.createLeaf('leaf-source', source.id);
    const targetLeaf = PsychePanes.createLeaf('leaf-target', target.id);
    const root = PsychePanes.insertBelow(sourceLeaf, 'leaf-source', targetLeaf, 'split-target');
    const fullscreenLayout: PaneFocusLayout = {
      root,
      focusedLeafId: 'leaf-source',
      maximizedLeafId: 'leaf-source',
    };
    const fullscreenHarness = createPaneFocusHarness(
      [source, target],
      source.id,
      null,
      fullscreenLayout,
    );

    await expect(fullscreenHarness.focusThread(target.id)).resolves.toBe(true);
    expect(fullscreenHarness.state.activeThreadId).toBe(target.id);
    expect(fullscreenLayout.focusedLeafId).toBe('leaf-target');
    expect(fullscreenLayout.maximizedLeafId).toBe('leaf-target');
    expect(PsychePanes.findLeafById(fullscreenLayout.root, fullscreenLayout.maximizedLeafId)?.threadId)
      .toBe(target.id);

    const tiledLayout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-source-tiled', source.id),
        'leaf-source-tiled',
        PsychePanes.createLeaf('leaf-target-tiled', target.id),
        'split-tiled',
      ),
      focusedLeafId: 'leaf-source-tiled',
      maximizedLeafId: null,
    };
    const tiledHarness = createPaneFocusHarness([source, target], source.id, null, tiledLayout);

    await expect(tiledHarness.focusThread(target.id)).resolves.toBe(true);
    expect(tiledHarness.state.activeThreadId).toBe(target.id);
    expect(tiledLayout.focusedLeafId).toBe('leaf-target-tiled');
    expect(tiledLayout.maximizedLeafId).toBeNull();
  });

  it('focuses the pane that Ctrl-number names and ignores numbers without one', async () => {
    const thread = (id: string): PaneFocusThread => ({
      id,
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: `pane-${id}` },
      host: { contains: () => false },
      term: null,
    });
    const first = thread('thread-first');
    const second = thread('thread-second');
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-first', first.id),
        'leaf-first',
        PsychePanes.createLeaf('leaf-second', second.id),
        'split-second',
      ),
      focusedLeafId: 'leaf-first',
    };
    const harness = createPaneFocusHarness([first, second], first.id, null, layout);
    const routeGlobalShortcut = compileFunction<
      (event: Record<string, unknown>) => Promise<void>
    >(functionSource('routeGlobalShortcut'), {
      runNewShellCommand: async () => undefined,
      routeGitPaneShortcut: () => false,
      isTerminalInput: () => false,
      routeFilesShortcut: () => false,
      canvasThreadIds: () => [first.id, second.id],
      focusThread: harness.focusThread,
    });
    const press = (digit: number) => {
      const event = {
        key: String(digit),
        code: `Digit${digit}`,
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: null,
        preventDefault: vi.fn(),
      };
      return routeGlobalShortcut(event).then(() => event);
    };

    expect((await press(2)).preventDefault).toHaveBeenCalledOnce();
    expect(harness.state.activeThreadId).toBe(second.id);
    expect(layout.focusedLeafId).toBe('leaf-second');

    expect((await press(3)).preventDefault).not.toHaveBeenCalled();
    expect(harness.state.activeThreadId).toBe(second.id);
  });

  it('rejects a tearing-down browser pane before centralized focus mutates state', async () => {
    const source: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-source' },
      host: { contains: () => false },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-browser',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-browser' },
      host: { contains: () => false },
      term: null,
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-source', source.id),
        'leaf-source',
        PsychePanes.createLeaf('leaf-browser', target.id),
        'split-browser',
      ),
      focusedLeafId: 'leaf-source',
      maximizedLeafId: 'leaf-source',
    };
    const harness = createPaneFocusHarness([source, target], source.id, null, layout);
    harness.browserPaneLifecycle(target).tearingDown = true;

    await expect(harness.focusThread(target.id)).resolves.toBe(false);

    expect(harness.state.activeThreadId).toBe(source.id);
    expect(harness.project.lastActiveThreadId).toBe(source.id);
    expect(layout.focusedLeafId).toBe('leaf-source');
    expect(layout.maximizedLeafId).toBe('leaf-source');
    expect(harness.queued).toHaveLength(0);
  });

  it.each(['closing', 'tearing-down'] as const)(
    'does not mutate fullscreen when a minimap target becomes %s before activation',
    async (staleState) => {
      const harness = createMinimapFocusHarness(
        staleState === 'tearing-down' ? 'web' : 'shell',
      );
      if (staleState === 'tearing-down') {
        harness.browserPaneLifecycle(harness.target).tearingDown = true;
      } else {
        harness.target.closing = true;
      }

      await harness.entry.emit('click');

      expect(harness.state.activeThreadId).toBe(harness.source.id);
      expect(harness.project.lastActiveThreadId).toBe(harness.source.id);
      expect(harness.layout.focusedLeafId).toBe('leaf-source');
      expect(harness.layout.maximizedLeafId).toBe('leaf-source');
      expect(harness.queued).toHaveLength(0);
    },
  );

  it('switches fullscreen to Files when its minimap preview is activated', async () => {
    const filesPane = {
      id: 'files-project-repo',
      kind: 'files',
      activeFileId: 'file-a',
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-source', 'thread-source'),
        'leaf-source',
        PsychePanes.createLeaf('leaf-files', filesPane.id),
        'split-files',
      ),
      focusedLeafId: 'leaf-source',
      maximizedLeafId: 'leaf-source',
    };
    const terminalArea = new FakeMinimapElement('section');
    const toggled: unknown[] = [];
    let restoredEditorFocus = 0;
    const renderPaneMinimap = compileFunction<
      (paneLayout: PaneFocusLayout, activeFile: unknown) => void
    >(functionSource('renderPaneMinimap'), {
      terminalArea,
      document: {
        createElement: (tagName: string) => new FakeMinimapElement(tagName),
      },
      paneMinimapItems: () => [{
        kind: 'file',
        id: 'file-a',
        label: 'Button.tsx',
        detail: 'src/Button.tsx',
        current: false,
        thread: null,
        surface: filesPane,
      }],
      paneGlyphFor: () => 'F',
      sessionStatusClass: () => '',
      PsychePanes,
      filesPaneHasCanvasFocus: () => false,
      returnFromFileFocus: async () => false,
      focusThread: async () => false,
      togglePaneMaximize: (surface: unknown) => { toggled.push(surface); },
      restoreFileEditorFocus: () => { restoredEditorFocus += 1; },
    });

    renderPaneMinimap(layout, null);
    const entry = terminalArea.querySelector('.minimap-pane');
    if (!entry) throw new Error('missing Files minimap pane');
    await entry.emit('click');

    expect(toggled).toEqual([filesPane]);
    expect(restoredEditorFocus).toBe(0);
  });

  it('does not mutate layout when maximizing an inactive tearing-down browser', () => {
    const source: PaneFocusThread = {
      id: 'thread-maximize-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-maximize-source' },
      host: { contains: () => false },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-maximize-browser',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-maximize-browser' },
      host: { contains: () => false },
      term: null,
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-maximize-source', source.id),
        'leaf-maximize-source',
        PsychePanes.createLeaf('leaf-maximize-browser', target.id),
        'split-maximize-browser',
      ),
      focusedLeafId: 'leaf-maximize-source',
      maximizedLeafId: 'leaf-maximize-source',
    };
    const harness = createPaneFocusHarness([source, target], source.id, null, layout);
    harness.browserPaneLifecycle(target).tearingDown = true;
    const focusThread = vi.fn(harness.focusThread);
    const renderPaneWorkspace = vi.fn();
    const togglePaneMaximize = compileFunction<
      (surface: PaneFocusThread) => void
    >(functionSource('togglePaneMaximize'), {
      canvasSurfaceById: (id: string) => (
        harness.state.threads.find((thread) => thread.id === id) || null
      ),
      paneLayoutForThread: () => layout,
      paneSurfaceFocusEligible: harness.paneSurfaceFocusEligible,
      findThread: (id: string) => (
        harness.state.threads.find((thread) => thread.id === id) || null
      ),
      focusThread,
      renderPaneWorkspace,
      state: harness.state,
      PsychePanes,
    });

    togglePaneMaximize(target);

    expect(harness.state.activeThreadId).toBe(source.id);
    expect(harness.project.lastActiveThreadId).toBe(source.id);
    expect(layout.focusedLeafId).toBe('leaf-maximize-source');
    expect(layout.maximizedLeafId).toBe('leaf-maximize-source');
    expect(focusThread).not.toHaveBeenCalled();
    expect(renderPaneWorkspace).not.toHaveBeenCalled();
  });

  it('preserves fullscreen for a siderail pane selection', async () => {
    const source: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-source' },
      host: { contains: () => false },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-target',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-target' },
      host: { contains: () => false },
      term: null,
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-source', source.id),
        'leaf-source',
        PsychePanes.createLeaf('leaf-target', target.id),
        'split-target',
      ),
      focusedLeafId: 'leaf-source',
      maximizedLeafId: 'leaf-source',
    };
    const harness = createPaneFocusHarness([source, target], source.id, null, layout);
    const focusThreadFromSidebar = compileFunction<
      (thread: PaneFocusThread) => Promise<boolean>
    >(functionSource('focusThreadFromSidebar'), {
      paneLayoutForThread: () => layout,
      focusThread: harness.focusThread,
    });

    await expect(focusThreadFromSidebar(target)).resolves.toBe(true);
    expect(harness.state.activeThreadId).toBe(target.id);
    expect(layout.focusedLeafId).toBe('leaf-target');
    expect(layout.maximizedLeafId).toBe('leaf-target');
  });

  it('restores tiling instead of transferring a stale maximized leaf', async () => {
    const source: PaneFocusThread = {
      id: 'thread-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-source' },
      host: { contains: () => false },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-target',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-target' },
      host: { contains: () => false },
      term: null,
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-source', source.id),
        'leaf-source',
        PsychePanes.createLeaf('leaf-target', target.id),
        'split-target',
      ),
      focusedLeafId: 'leaf-source',
      maximizedLeafId: 'leaf-gone',
    };
    const harness = createPaneFocusHarness([source, target], source.id, null, layout);

    await expect(harness.focusThread(target.id)).resolves.toBe(true);
    expect(harness.state.activeThreadId).toBe(target.id);
    expect(layout.focusedLeafId).toBe('leaf-target');
    expect(layout.maximizedLeafId).toBeNull();
  });

  it('allows explicit focus-out and focus-in when refocusing the current target', async () => {
    const activeElement = { id: 'same-target' };
    const thread: PaneFocusThread = {
      id: 'thread-current',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-current' },
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const harness = createPaneFocusHarness([thread], thread.id, activeElement);
    const reports: Array<[string, boolean]> = [];
    thread.term = {
      blur: () => {
        reports.push([
          'target-out',
          harness.shouldSuppressTerminalData(thread, '\x1b[O'),
        ]);
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        reports.push([
          'target-in',
          harness.shouldSuppressTerminalData(thread, '\x1b[I'),
        ]);
        harness.documentRef.activeElement = activeElement;
      },
    };

    await expect(harness.focusThread(thread.id)).resolves.toBe(true);
    expect(reports).toEqual([['target-out', false]]);
    expect(harness.queued).toHaveLength(1);

    harness.queued.shift()?.();
    expect(reports).toEqual([
      ['target-out', false],
      ['target-in', false],
    ]);
    expect(thread.internalFocusReportTokens).toBeUndefined();
  });
});
