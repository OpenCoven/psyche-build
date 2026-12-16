import { describe, expect, it } from 'vitest';
import {
  PsychePanes,
  functionSource,
  compileFunction,
  type PaneFocusThread,
  type PaneFocusLayout,
  compilePaneFocusEligible,
  compilePaneFocusSuccessor,
  createPaneFocusHarness,
  createPaneRemovalLifecycleHarness,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('blurs an active hidden pane before removal and only focuses its validated successor', async () => {
    const sourceElement = { id: 'hide-source' };
    const targetElement = { id: 'hide-target' };
    const source: PaneFocusThread = {
      id: 'thread-hide-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      hidden: false,
      metricsGeneration: 0,
      metricsRefreshTimer: 0,
      pane: { id: 'pane-hide-source' },
      host: { contains: (node: unknown) => node === sourceElement },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-hide-target',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      hidden: false,
      pane: { id: 'pane-hide-target' },
      host: { contains: (node: unknown) => node === targetElement },
      term: null,
    };
    const harness = createPaneFocusHarness(
      [source, target],
      source.id,
      sourceElement,
    );
    const events: string[] = [];
    source.term = {
      blur: () => {
        events.push(
          `source-out:${harness.shouldSuppressTerminalData(source, '\x1b[O')}`,
        );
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
        events.push(
          `target-in:${harness.shouldSuppressTerminalData(target, '\x1b[I')}`,
        );
        harness.documentRef.activeElement = targetElement;
      },
    };

    const key = 'project-a\0/repo';
    const root = PsychePanes.insertBelow(
      PsychePanes.createLeaf('leaf-source', source.id),
      'leaf-source',
      PsychePanes.createLeaf('leaf-target', target.id),
      'split-hide',
    );
    const paneLayouts = new Map([[key, {
      root,
      focusedLeafId: 'leaf-source',
    }]]);
    const detachThreadPaneImpl = compileFunction<(
      thread: PaneFocusThread,
    ) => string | null>(functionSource('detachThreadPane'), {
      focusedTerminalThreadForRender: harness.focusedTerminalThreadForRender,
      withTerminalFocusReportToken: harness.withTerminalFocusReportToken,
      paneLayoutKey: () => key,
      paneLayouts,
      PsychePanes,
    });
    const detachThreadPane = (thread: PaneFocusThread) => {
      const nextThreadId = detachThreadPaneImpl(thread);
      events.push('detach');
      if (thread.pane) harness.attachedPanes.delete(thread.pane);
      harness.documentRef.activeElement = null;
      return nextThreadId;
    };
    const hideThread = compileFunction<(id: string) => boolean>(
      functionSource('hideThread'),
      {
        findThread: (id: string) => (
          harness.state.threads.find((thread) => thread.id === id) || null
        ),
        detachThreadPane,
        retainFileFocusAfterThreadRemoval: () => false,
        state: harness.state,
        focusThread: harness.focusThread,
        renderPaneWorkspace: harness.renderPaneWorkspace,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      },
    );

    expect(hideThread(source.id)).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    while (harness.queued.length) harness.queued.shift()?.();

    expect(events).toEqual([
      'source-out:false',
      'detach',
      'target-in:false',
    ]);
    expect(source.hidden).toBe(true);
    expect(harness.state.activeThreadId).toBe(target.id);
    expect(source.internalFocusReportTokens).toBeUndefined();
    expect(target.internalFocusReportTokens).toBeUndefined();
  });

  it.each(['close', 'hide'] as const)(
    'chooses the %s replacement from the active focus set while another member is fullscreen',
    async (action) => {
      const source: PaneFocusThread = {
        id: 'thread-remove-source',
        kind: 'shell',
        projectId: 'project-a',
        worktreePath: '/repo',
        status: 'running',
        closing: false,
        closeStarted: false,
        hidden: false,
        metricsGeneration: 0,
        metricsRefreshTimer: 0,
        startInFlight: false,
        pane: { id: 'pane-remove-source' },
        host: { contains: () => false },
        term: null,
      };
      const excluded: PaneFocusThread = {
        id: 'thread-remove-excluded',
        kind: 'shell',
        projectId: 'project-a',
        worktreePath: '/repo',
        status: 'running',
        pane: { id: 'pane-remove-excluded' },
        host: { contains: () => false },
        term: null,
      };
      const member: PaneFocusThread = {
        id: 'thread-remove-member',
        kind: 'shell',
        projectId: 'project-a',
        worktreePath: '/repo',
        status: 'running',
        pane: { id: 'pane-remove-member' },
        host: { contains: () => false },
        term: null,
      };
      const root = PsychePanes.insertBelow(
        PsychePanes.insertBelow(
          PsychePanes.createLeaf('leaf-remove-source', source.id),
          'leaf-remove-source',
          PsychePanes.createLeaf('leaf-remove-excluded', excluded.id),
          'split-remove-excluded',
        ),
        'leaf-remove-excluded',
        PsychePanes.createLeaf('leaf-remove-member', member.id),
        'split-remove-member',
      );
      const layout: PaneFocusLayout = {
        root,
        focusedLeafId: 'leaf-remove-source',
        maximizedLeafId: 'leaf-remove-member',
        activeSetId: 'set-remove',
      };
      const focusSets = [{
        id: 'set-remove',
        threadIds: [source.id, member.id],
      }];
      const paneFocusEligible = compilePaneFocusEligible(focusSets);
      const harness = createPaneFocusHarness(
        [source, excluded, member],
        source.id,
        null,
        layout,
        paneFocusEligible,
      );
      const canvasSurfaceById = (id: string) => (
        harness.state.threads.find((thread) => thread.id === id) || null
      );
      const resolvePaneFocusSuccessor = compilePaneFocusSuccessor(
        focusSets,
        canvasSurfaceById,
        harness.paneSurfaceFocusEligible,
      );
      const key = 'project-a\0/repo';
      const paneLayouts = new Map([[key, layout]]);
      const detachThreadPaneImpl = compileFunction<(
        thread: PaneFocusThread,
      ) => string | null>(functionSource('detachThreadPane'), {
        canvasSurfaceById,
        focusedTerminalThreadForRender: harness.focusedTerminalThreadForRender,
        withTerminalFocusReportToken: harness.withTerminalFocusReportToken,
        paneLayoutKey: () => key,
        paneLayouts,
        paneFocusEligible,
        paneSurfaceFocusEligible: harness.paneSurfaceFocusEligible,
        resolvePaneFocusSuccessor,
        PsychePanes,
      });
      const detachThreadPane = (thread: PaneFocusThread) => {
        const nextThreadId = detachThreadPaneImpl(thread);
        if (thread.pane) harness.attachedPanes.delete(thread.pane);
        return nextThreadId;
      };
      const sharedDependencies = {
        findThread: (id: string) => (
          harness.state.threads.find((thread) => thread.id === id) || null
        ),
        detachThreadPane,
        retainFileFocusAfterThreadRemoval: () => false,
        state: harness.state,
        focusThread: harness.focusThread,
        canvasSurfaceById,
        paneLayoutForThread: () => layout,
        paneSurfaceFocusEligible: harness.paneSurfaceFocusEligible,
        resolvePaneFocusSuccessor,
        PsychePanes,
        renderPaneWorkspace: harness.renderPaneWorkspace,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
      };

      if (action === 'close') {
        const closeThread = compileFunction<(id: string) => Promise<boolean>>(
          functionSource('closeThread'),
          {
            ...sharedDependencies,
            forgetThreadInSets: () => undefined,
            stopThreadPty: async () => true,
            setProjectStatus: () => undefined,
            findProject: () => harness.project,
          },
        );
        await expect(closeThread(source.id)).resolves.toBe(true);
      } else {
        const hideThread = compileFunction<(id: string) => boolean>(
          functionSource('hideThread'),
          sharedDependencies,
        );
        expect(hideThread(source.id)).toBe(true);
      }
      await Promise.resolve();
      await Promise.resolve();

      expect(harness.state.activeThreadId).toBe(member.id);
      expect(harness.project.lastActiveThreadId).toBe(member.id);
      expect(layout.focusedLeafId).toBe('leaf-remove-member');
      expect(layout.maximizedLeafId).toBe('leaf-remove-member');
    },
  );

  it.each(['close', 'hide'] as const)(
    'skips a tearing-down browser when choosing the %s successor',
    async (action) => {
      const { harness, healthy, layout, remove } =
        createPaneRemovalLifecycleHarness(true);

      await remove(action);

      expect(harness.state.activeThreadId).toBe(healthy.id);
      expect(harness.project.lastActiveThreadId).toBe(healthy.id);
      expect(layout.focusedLeafId).toBe('leaf-remove-healthy');
      expect(layout.maximizedLeafId).toBe('leaf-remove-healthy');
    },
  );

  it.each(['close', 'hide'] as const)(
    'clears and renders after %s when only a tearing-down successor remains',
    async (action) => {
      const { harness, layout, remove, renderOptions } =
        createPaneRemovalLifecycleHarness(false);

      await remove(action);

      expect(harness.state.activeThreadId).toBeNull();
      expect(layout.focusedLeafId).toBeNull();
      expect(renderOptions).toEqual([{ preserveTerminalFocus: false }]);
    },
  );

  it.each(['tearing-down', 'hidden'] as const)(
    'revalidates a successor that becomes %s during async close',
    async (staleDuringStop) => {
      const { harness, healthy, layout, remove } =
        createPaneRemovalLifecycleHarness(true, staleDuringStop);

      await remove('close');

      expect(harness.state.activeThreadId).toBe(healthy.id);
      expect(harness.project.lastActiveThreadId).toBe(healthy.id);
      expect(layout.focusedLeafId).toBe('leaf-remove-healthy');
      expect(layout.maximizedLeafId).toBe('leaf-remove-healthy');
    },
  );

  it('clears and renders when the close successor becomes ineligible during async stop', async () => {
    const { harness, layout, remove, renderOptions } =
      createPaneRemovalLifecycleHarness(false, 'tearing-down');

    await remove('close');

    expect(harness.state.activeThreadId).toBeNull();
    expect(layout.focusedLeafId).toBeNull();
    expect(renderOptions).toEqual([{ preserveTerminalFocus: false }]);
  });

  it('allows focus-out when closing the active pane without a successor', async () => {
    const sourceElement = { id: 'close-source' };
    const source: PaneFocusThread = {
      id: 'thread-close-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      closing: false,
      closeStarted: false,
      metricsGeneration: 0,
      metricsRefreshTimer: 0,
      startInFlight: false,
      pane: { id: 'pane-close-source' },
      host: { contains: (node: unknown) => node === sourceElement },
      term: null,
    };
    const harness = createPaneFocusHarness([source], source.id, sourceElement);
    const events: string[] = [];
    source.term = {
      blur: () => {
        events.push(
          `source-out:${harness.shouldSuppressTerminalData(source, '\x1b[O')}`,
        );
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        events.push('unexpected-source-focus');
      },
      dispose: () => {
        events.push('dispose');
      },
    };

    const key = 'project-a\0/repo';
    const paneLayouts = new Map([[key, {
      root: PsychePanes.createLeaf('leaf-source', source.id),
      focusedLeafId: 'leaf-source',
    }]]);
    const detachThreadPaneImpl = compileFunction<(
      thread: PaneFocusThread,
    ) => string | null>(functionSource('detachThreadPane'), {
      focusedTerminalThreadForRender: harness.focusedTerminalThreadForRender,
      withTerminalFocusReportToken: harness.withTerminalFocusReportToken,
      paneLayoutKey: () => key,
      paneLayouts,
      PsychePanes,
    });
    const closeThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('closeThread'),
      {
        forgetThreadInSets: () => undefined,
        findThread: (id: string) => (
          harness.state.threads.find((thread) => thread.id === id) || null
        ),
        detachThreadPane: (thread: PaneFocusThread) => {
          const nextThreadId = detachThreadPaneImpl(thread);
          events.push('detach');
          if (thread.pane) harness.attachedPanes.delete(thread.pane);
          harness.documentRef.activeElement = null;
          return nextThreadId;
        },
        retainFileFocusAfterThreadRemoval: () => false,
        pendingDataBuffers: new Map(),
        stopThreadPty: () => Promise.resolve(true),
        state: harness.state,
        renderPaneWorkspace: harness.renderPaneWorkspace,
        setProjectStatus: () => undefined,
        findProject: () => harness.project,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        focusThread: () => {
          events.push('unexpected-target-focus');
        },
      },
    );

    await expect(closeThread(source.id)).resolves.toBe(true);
    expect(events).toEqual([
      'dispose',
      'source-out:false',
      'detach',
    ]);
    expect(harness.state.activeThreadId).toBeNull();
    expect(harness.queued).toHaveLength(0);
    expect(source.internalFocusReportTokens).toBeUndefined();
  });

  it('allows focus-out without restoring the old worktree layout', async () => {
    const sourceElement = { id: 'worktree-source' };
    const source: PaneFocusThread = {
      id: 'thread-worktree-source',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/old',
      status: 'running',
      pane: { id: 'pane-worktree-source' },
      host: { contains: (node: unknown) => node === sourceElement },
      term: null,
    };
    const target: PaneFocusThread = {
      id: 'thread-worktree-target',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/target',
      status: 'running',
      pane: { id: 'pane-worktree-target' },
      host: { contains: () => false },
      term: { blur: () => undefined, focus: () => undefined },
    };
    const harness = createPaneFocusHarness(
      [source, target],
      source.id,
      sourceElement,
    );
    const reports: Array<[string, boolean]> = [];
    source.term = {
      blur: () => {
        reports.push([
          'source-out',
          harness.shouldSuppressTerminalData(source, '\x1b[O'),
        ]);
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        reports.push(['unexpected-source-in', false]);
      },
    };
    const activateProjectWorktree = compileFunction<(
      project: typeof harness.project,
      worktreePath: string,
    ) => Promise<boolean>>(functionSource('activateProjectWorktree'), {
      showTerminalView: async () => true,
      state: harness.state,
      setActiveProject: async () => {
        throw new Error('unexpected project switch');
      },
      activatePaneLayoutFocus: (
        _project: typeof harness.project,
        worktreePath: string,
      ) => {
        expect(worktreePath).toBe('/target');
        harness.state.activeThreadId = target.id;
      },
      renderPaneWorkspace: harness.renderPaneWorkspace,
      renderGitSurface: () => false,
      renderPanel: () => undefined,
      currentPanel: () => 'browser',
      loadAgentSkills: () => undefined,
      refreshSidebar: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => undefined,
    });

    await expect(
      activateProjectWorktree(harness.project, '/target'),
    ).resolves.toBe(true);
    expect(reports).toEqual([['source-out', false]]);
    expect(harness.queued).toHaveLength(0);
    expect(harness.state.activeThreadId).toBe(target.id);
    expect(source.internalFocusReportTokens).toBeUndefined();
  });
});
