import { describe, it, expect } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  type BrowserNavigationTab,
  type BrowserPaneThreadFixture,
  browserLifecycleHarness,
  browserNavigationDependencies,
  browserNativeEventHandlers,
} from './harness.js';

describe('Tauri native browser lifecycle', () => {
  it('updates project A metadata without resurfacing A after switching to project B', async () => {
    let resolveNavigation!: () => void;
    const state = { activeProjectId: 'project-a' };
    const projectA = {
      id: 'project-a',
      selectedWorktreePath: '/workspace-a',
    };
    const projectB = {
      id: 'project-b',
      selectedWorktreePath: '/workspace-b',
    };
    const tabA: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old-a.example',
      created: false,
      loading: false,
      title: 'Old A',
      history: ['https://old-a.example'],
      historyIndex: 0,
    };
    const tabB: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'https://b.example',
      created: true,
      loading: false,
      title: 'B',
      history: ['https://b.example'],
      historyIndex: 0,
    };
    const browserA = { activeTabId: tabA.id, tabs: [tabA] };
    const browserB = { activeTabId: tabB.id, tabs: [tabB] };
    const paneA = {
      id: 'web-pane-a',
      kind: 'web',
      projectId: projectA.id,
      worktreePath: projectA.selectedWorktreePath,
      hidden: false,
    };
    const paneB = {
      id: 'web-pane-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath: projectB.selectedWorktreePath,
      hidden: false,
    };
    const nativeCalls: Array<[string, Record<string, unknown>]> = [];
    const controlCalls: string[] = [];
    let visibleLabel: string | null = null;
    const activeProject = () => state.activeProjectId === projectA.id ? projectA : projectB;
    const activeWorkspaceRoot = (project: typeof projectA | typeof projectB) =>
      project.selectedWorktreePath;
    const ensureBrowserModel = (project: typeof projectA | typeof projectB) =>
      project.id === projectA.id ? browserA : browserB;
    const findBrowserPane = (projectId: string, worktreePath: string) => {
      if (projectId === projectA.id && worktreePath === projectA.selectedWorktreePath) return paneA;
      if (projectId === projectB.id && worktreePath === projectB.selectedWorktreePath) return paneB;
      return null;
    };
    const findThread = (threadId: string) => {
      if (threadId === paneA.id) return paneA;
      if (threadId === paneB.id) return paneB;
      return null;
    };
    const currentBrowserTab = (project: typeof projectA | typeof projectB) => {
      const browser = ensureBrowserModel(project);
      return browser.tabs.find((tab) => tab.id === browser.activeTabId) ?? null;
    };
    const browserLabelForTab = (
      project: typeof projectA | typeof projectB,
      tab: BrowserNavigationTab,
    ) => `${project.id}:${tab.id}`;
    const visibleBrowserBounds = () => ({ x: 10, y: 20, w: 300, h: 200 });
    const invoke = (
      command: string,
      args: Record<string, unknown>,
    ): Promise<void> => {
      nativeCalls.push([command, args]);
      if (command === 'browser_navigate') {
        return new Promise<void>((resolve) => {
          resolveNavigation = () => {
            visibleLabel = String(args.label);
            resolve();
          };
        });
      }
      if (command === 'browser_hide_all_except') {
        visibleLabel = typeof args.label === 'string' ? args.label : null;
      }
      return Promise.resolve();
    };
    const browserNavigationOwnsVisiblePane = compileFunction<
      (context: {
        project: typeof projectA;
        worktreePath: string;
        pane: typeof paneA;
      }) => boolean
    >(functionSource(mainJs, 'browserNavigationOwnsVisiblePane'), {
      state,
      activeProject,
      activeWorkspaceRoot,
      findBrowserPane,
      findThread,
      browserPaneIsClosing: browserLifecycleHarness().browserPaneIsClosing,
      visibleBrowserBounds,
    });
    const syncBrowserBounds = compileFunction<
      () => void
    >(functionSource(mainJs, 'syncBrowserBounds'), {
      activeProject,
      currentBrowserTab,
      browserLabelForTab,
      visibleBrowserBounds,
      invoke,
    });
    const dependencies = browserNavigationDependencies(
      projectA,
      browserA,
      tabA,
      invoke,
    );
    Object.assign(dependencies, {
      state,
      activeProject,
      activeWorkspaceRoot,
      ensureBrowserModel,
      currentBrowserTab,
      createBrowserPane: async () => paneA,
      findBrowserPane,
      findThread,
      visibleBrowserBounds,
      browserLabelForTab,
      renderBrowserTabs: () => controlCalls.push(`render:${state.activeProjectId}`),
      updateBrowserControls: () => controlCalls.push(`controls:${state.activeProjectId}`),
      syncUrlInput: () => controlCalls.push(`url:${state.activeProjectId}`),
      syncProjectBrowser: () => {
        controlCalls.push(`sync:${state.activeProjectId}`);
        syncBrowserBounds();
      },
      scheduleBrowserBounds: syncBrowserBounds,
      syncBrowserBounds,
      browserNavigationOwnsVisiblePane,
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    const navigation = navigateBrowser('https://new-a.example', { tabId: tabA.id });
    await Promise.resolve();
    await Promise.resolve();
    expect(nativeCalls).toEqual([[
      'browser_navigate',
      expect.objectContaining({
        label: 'project-a:tab-a',
        url: 'https://new-a.example',
        x: 10,
        y: 20,
        w: 300,
        h: 200,
      }),
    ]]);

    state.activeProjectId = projectB.id;
    syncBrowserBounds();
    const controlsBeforeCompletion = controlCalls.slice();

    resolveNavigation();
    await expect(navigation).resolves.toBe(true);

    expect(tabA).toMatchObject({
      created: true,
      url: 'https://new-a.example',
      title: 'https://new-a.example',
      history: ['https://old-a.example', 'https://new-a.example'],
      historyIndex: 1,
    });
    expect(browserB.activeTabId).toBe(tabB.id);
    expect(controlCalls).toEqual(controlsBeforeCompletion);
    expect(visibleLabel).toBe('project-b:tab-b');
    expect(nativeCalls.slice(1)).toEqual([
      ['browser_hide_all_except', { label: 'project-b:tab-b' }],
      ['browser_set_bounds', {
        label: 'project-b:tab-b',
        x: 10,
        y: 20,
        w: 300,
        h: 200,
      }],
      ['browser_hide_all_except', { label: 'project-b:tab-b' }],
      ['browser_set_bounds', {
        label: 'project-b:tab-b',
        x: 10,
        y: 20,
        w: 300,
        h: 200,
      }],
    ]);
  });

  it('does not reactivate an abandoned project or worktree when queued navigation begins', async () => {
    let resolveFirst!: () => void;
    const state = {
      activeProjectId: 'project-a',
      threads: [] as BrowserPaneThreadFixture[],
    };
    const projectA = {
      id: 'project-a',
      selectedWorktreePath: '/workspace-a',
    };
    const projectB = {
      id: 'project-b',
      selectedWorktreePath: '/workspace-b',
    };
    const tabA: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old-a.example',
      created: true,
      loading: false,
      title: 'Old A',
      history: ['https://old-a.example'],
      historyIndex: 0,
    };
    const browserA = { activeTabId: tabA.id, tabs: [tabA] };
    const paneA: BrowserPaneThreadFixture = {
      id: 'web-pane-a',
      kind: 'web',
      projectId: projectA.id,
      worktreePath: projectA.selectedWorktreePath,
    };
    const paneB: BrowserPaneThreadFixture = {
      id: 'web-pane-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath: projectB.selectedWorktreePath,
    };
    state.threads.push(paneA, paneB);
    const nativeCalls: string[] = [];
    const paneCalls: string[] = [];
    const activeProject = () => state.activeProjectId === projectA.id ? projectA : projectB;
    const activeWorkspaceRoot = (project: typeof projectA | typeof projectB) =>
      project.selectedWorktreePath;
    const findBrowserPane = (projectId: string, worktreePath: string) =>
      state.threads.find((pane) =>
        pane.projectId === projectId && pane.worktreePath === worktreePath
      ) ?? null;
    const dependencies = browserNavigationDependencies(
      projectA,
      browserA,
      tabA,
      (command, args) => {
        if (command !== 'browser_navigate') return Promise.resolve();
        nativeCalls.push(String(args.url));
        if (args.url === 'https://first.example') {
          return new Promise<void>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve();
      },
    );
    Object.assign(dependencies, {
      state,
      activeProject,
      activeWorkspaceRoot,
      findProject: (projectId: string) => projectId === projectA.id
        ? projectA
        : projectId === projectB.id ? projectB : null,
      ensureBrowserModel: () => browserA,
      findBrowserPane,
      findThread: (threadId: string) =>
        state.threads.find((pane) => pane.id === threadId) ?? null,
      createBrowserPane: async (project: typeof projectA) => {
        paneCalls.push(`create:${project.id}:${project.selectedWorktreePath}`);
        state.activeProjectId = project.id;
        const existing = findBrowserPane(project.id, project.selectedWorktreePath);
        if (existing) return existing;
        const pane = {
          id: `web-pane-${state.threads.length}`,
          kind: 'web',
          projectId: project.id,
          worktreePath: project.selectedWorktreePath,
        };
        state.threads.push(pane);
        return pane;
      },
      browserNavigationOwnsVisiblePane: () => false,
      scheduleBrowserBounds: () => {},
      syncBrowserBounds: () => {},
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    const first = navigateBrowser('https://first.example', { tabId: tabA.id });
    const second = navigateBrowser('https://second.example', { tabId: tabA.id });
    await Promise.resolve();
    await Promise.resolve();
    expect(nativeCalls).toEqual(['https://first.example']);

    state.activeProjectId = projectB.id;
    projectA.selectedWorktreePath = '/workspace-a-other';
    const panesAfterSwitch = state.threads.slice();
    const paneCallCountAfterSwitch = paneCalls.length;

    resolveFirst();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);

    expect(state.activeProjectId).toBe(projectB.id);
    expect(activeWorkspaceRoot(activeProject())).toBe('/workspace-b');
    expect(state.threads).toEqual(panesAfterSwitch);
    expect(paneCalls).toHaveLength(paneCallCountAfterSwitch);
    expect(nativeCalls).toEqual(['https://first.example']);
  });

  it('rejects delayed native events from superseded navigation and accepts current events', () => {
    const lifecycle = browserLifecycleHarness();
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://first.example',
      created: true,
      loading: true,
      title: 'First title',
      history: ['https://first.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    project.browsersByWorktree['/workspace'] = browser;
    const pane: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: project.id,
      worktreePath: '/workspace',
    };
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      generation: 2,
      nativeLabel: 'native-tab-a',
      pendingGeneration: 2,
      pendingUrl: 'https://second.example',
      pendingNavigationToken: 'second-token',
      liveGeneration: 1,
      liveUrl: 'https://first.example',
      liveNavigationToken: 'first-token',
      eventUrl: null,
      viewLive: true,
    });
    const handlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane,
    });

    expect(handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url: 'https://first.example',
        phase: 'started',
        navigationToken: lifecycle.browserTabLifecycle(tab).pendingNavigationToken,
      },
    })).toBe(false);
    expect(handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url: 'https://first.example',
        phase: 'finished',
        navigationToken: lifecycle.browserTabLifecycle(tab).pendingNavigationToken,
      },
    })).toBe(false);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'native-tab-a',
        url: 'https://first.example',
        title: 'Stale first title',
        generation: 1,
        navigationToken: 'first-token',
      },
    })).toBe(false);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'stale-native-label',
        url: 'https://second.example',
        title: 'Stale label title',
        generation: 2,
        navigationToken: 'second-token',
      },
    })).toBe(false);
    expect(tab).toMatchObject({
      url: 'https://first.example',
      title: 'First title',
      loading: true,
    });
    expect(handlers.calls).toEqual([]);

    lifecycle.browserTabLifecycle(tab).pendingGeneration = 1;
    expect(handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url: 'https://second.example',
        phase: 'started',
        navigationToken: 'second-token',
      },
    })).toBe(false);
    lifecycle.browserTabLifecycle(tab).pendingGeneration = 2;

    expect(handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url: 'https://second.example',
        phase: 'started',
        navigationToken: 'second-token',
      },
    })).toBe(true);
    expect(tab.loading).toBe(true);
    expect(handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url: 'https://second.example',
        phase: 'finished',
        navigationToken: 'second-token',
      },
    })).toBe(true);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'native-tab-a',
        url: 'https://second.example',
        title: 'Current second title',
        generation: 2,
        navigationToken: 'second-token',
      },
    })).toBe(true);
    expect(tab).toMatchObject({
      url: 'https://second.example',
      title: 'Current second title',
      loading: false,
    });
    expect(handlers.calls).toEqual([
      'render',
      'controls',
      'render',
      'url',
      'save',
      'render',
      'save',
    ]);
  });

  it('retires an obsolete navigation when automation invalidation fails', async () => {
    const lifecycle = browserLifecycleHarness();
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://attempted.example',
      created: true,
      loading: true,
      title: 'Attempted title',
      history: ['https://saved.example', 'https://attempted.example'],
      historyIndex: 1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    project.browsersByWorktree['/workspace'] = browser;
    const pane: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: project.id,
      worktreePath: '/workspace',
    };
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      generation: 3,
      invalidationGeneration: 1,
      nativeLabel: 'native-tab-a',
      pendingGeneration: 3,
      pendingUrl: 'https://attempted.example',
      pendingNavigationToken: 'failed-token',
      liveGeneration: 3,
      controlGeneration: 3,
      liveUrl: 'https://attempted.example',
      liveNavigationToken: 'failed-token',
      eventUrl: 'https://attempted.example',
      viewLive: true,
      navigationSnapshot: {
        url: 'https://saved.example',
        title: 'Saved title',
        history: ['https://saved.example'],
        historyIndex: 0,
      },
    });
    const handlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane,
    });
    const nativeCalls: string[] = [];
    const statuses: Array<[string, string]> = [];
    const discardObsoleteBrowserNavigation = compileFunction<
      (context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'discardObsoleteBrowserNavigation'), {
      ...lifecycle,
      invalidateBrowserAutomation: async () => false,
      removeBrowserControlResource: async () => {
        throw new Error('control resource must remain after failed invalidation');
      },
      invoke: async (command: string) => {
        nativeCalls.push(command);
      },
      syncProjectBrowser: () => handlers.calls.push('sync'),
      saveWorkspaceSoon: () => handlers.calls.push('save'),
      setStatus: (message: string, level: string) => statuses.push([message, level]),
      boundedBrowserError: compileFunction<
        (error: unknown) => string
      >(functionSource(mainJs, 'boundedBrowserError'), {}),
    });

    await expect(discardObsoleteBrowserNavigation({
      project,
      worktreePath: '/workspace',
      browser,
      pane,
      tab,
      generation: 3,
      label: 'project-a:tab-a',
      previousCreated: true,
      previousLoading: false,
      previousTitle: 'Saved title',
      previousUrl: 'https://saved.example',
      previousHistory: ['https://saved.example'],
      previousHistoryIndex: 0,
    })).resolves.toBe(false);

    expect(tab).toEqual({
      id: 'tab-a',
      url: 'https://saved.example',
      created: false,
      loading: false,
      title: 'Saved title',
      history: ['https://saved.example'],
      historyIndex: 0,
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      generation: 4,
      invalidationGeneration: 2,
      nativeLabel: null,
      pendingGeneration: 0,
      pendingUrl: null,
      pendingNavigationToken: null,
      liveGeneration: 0,
      controlGeneration: 0,
      liveUrl: null,
      liveNavigationToken: null,
      eventUrl: null,
      viewLive: false,
      navigationSnapshot: null,
    });
    expect(handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url: 'https://attempted.example',
        phase: 'finished',
        navigationToken: 'failed-token',
      },
    })).toBe(false);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'native-tab-a',
        url: 'https://attempted.example',
        title: 'Late attempted title',
      },
    })).toBe(false);
    expect(tab.title).toBe('Saved title');
    expect(nativeCalls).toEqual([]);
    expect(handlers.calls).toEqual(['sync', 'save']);
    expect(statuses).toEqual([['browser automation invalidation failed', 'error']]);
  });

  it('bounds obsolete native navigation cleanup failure status text', async () => {
    const lifecycle = browserLifecycleHarness();
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://attempted.example',
      created: true,
      loading: true,
      title: 'Attempted title',
      history: ['https://attempted.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      nativeLabel: 'native-tab-a',
      pendingGeneration: 1,
      pendingUrl: tab.url,
      pendingNavigationToken: 'attempted-token',
      viewLive: true,
    });
    const statuses: Array<[string, string]> = [];
    const nativeMessage = 'destroy\r\n\t\u0000\u0085\u2028failure ' + 'x'.repeat(500);
    const discardObsoleteBrowserNavigation = compileFunction<
      (context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'discardObsoleteBrowserNavigation'), {
      ...lifecycle,
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => true,
      invoke: async () => {
        throw new Error(nativeMessage);
      },
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
      setStatus: (message: string, level: string) => statuses.push([message, level]),
    });

    await expect(discardObsoleteBrowserNavigation({
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      label: 'project-a:tab-a',
      previousCreated: true,
      previousLoading: false,
      previousTitle: 'Saved title',
      previousUrl: 'https://saved.example',
      previousHistory: ['https://saved.example'],
      previousHistoryIndex: 0,
    })).resolves.toBe(false);

    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.[0]).toMatch(
      /^obsolete browser navigation cleanup failed for project-a:tab-a: destroy failure x+\.\.\.$/,
    );
    expect(statuses[0]?.[0]).not.toMatch(
      /[\r\n\t\u0000-\u001f\u007f-\u009f\u2028\u2029]/,
    );
    expect(statuses[0]?.[0].length).toBeLessThanOrEqual(
      'obsolete browser navigation cleanup failed for project-a:tab-a: '.length + 240,
    );
    expect(statuses[0]?.[1]).toBe('error');
  });

  it('ignores native events for dormant tabs and destroyed pane views', () => {
    const lifecycle = browserLifecycleHarness();
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://saved.example',
      created: false,
      loading: false,
      title: 'Saved title',
      history: ['https://saved.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    project.browsersByWorktree['/workspace'] = browser;
    const pane: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: project.id,
      worktreePath: '/workspace',
    };
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      generation: 1,
      nativeLabel: 'native-tab-a',
      liveGeneration: 1,
      liveUrl: tab.url,
      viewLive: false,
    });
    const handlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane,
    });
    const finishedEvent = {
      payload: {
        label: 'native-tab-a',
        url: tab.url,
        phase: 'finished',
      },
    };

    expect(handlers.handleBrowserPageLoad(finishedEvent)).toBe(false);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'native-tab-a',
        url: tab.url,
        title: 'Stale title',
      },
    })).toBe(false);

    tab.created = true;
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      viewLive: true,
      liveGeneration: 1,
    });
    lifecycle.browserTabLifecycle(tab).closing = true;
    expect(handlers.handleBrowserPageLoad(finishedEvent)).toBe(false);
    lifecycle.browserTabLifecycle(tab).closing = false;
    lifecycle.browserPaneLifecycle(pane).tearingDown = true;
    expect(handlers.handleBrowserPageLoad(finishedEvent)).toBe(false);
    lifecycle.browserPaneLifecycle(pane).tearingDown = false;
    handlers.setPane(null);
    expect(handlers.handleBrowserPageLoad(finishedEvent)).toBe(false);
    expect(tab).toMatchObject({
      url: 'https://saved.example',
      title: 'Saved title',
      loading: false,
    });
    expect(handlers.calls).toEqual([]);
  });

  it('replays a correlated pending DOM title only after native navigation settles', async () => {
    let resolveNavigation!: () => void;
    const lifecycle = browserLifecycleHarness();
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example',
      created: false,
      loading: false,
      title: 'Old title',
      history: ['https://old.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    project.browsersByWorktree['/workspace'] = browser;
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      (command) => command === 'browser_navigate'
        ? new Promise<void>((resolve) => { resolveNavigation = resolve; })
        : Promise.resolve(),
      lifecycle,
    );
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);
    const handlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane: dependencies.findBrowserPane() as BrowserPaneThreadFixture,
      nativeLabel: 'project-a:tab-a',
    });

    const navigation = navigateBrowser('https://current.example', { tabId: tab.id });
    let settled = false;
    navigation.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();

    const pending = lifecycle.browserTabLifecycle(tab);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'project-a:tab-a',
        url: 'https://current.example',
        title: 'Current title',
        generation: pending.pendingGeneration,
        navigationToken: pending.pendingNavigationToken || undefined,
      },
    })).toBe(true);
    expect(settled).toBe(false);
    expect(tab).toMatchObject({
      created: false,
      loading: true,
      url: 'https://old.example',
      title: 'https://current.example',
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      pendingTitle: 'Current title',
      pendingTitleUrl: 'https://current.example/',
      pendingTitleGeneration: pending.pendingGeneration,
      pendingTitleNavigationToken: pending.pendingNavigationToken,
    });

    resolveNavigation();
    await expect(navigation).resolves.toBe(true);
    expect(tab).toMatchObject({
      created: true,
      loading: false,
      url: 'https://current.example',
      title: 'Current title',
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      pendingTitle: null,
      pendingTitleUrl: null,
      pendingTitleGeneration: 0,
      pendingTitleNavigationToken: null,
    });
    expect(tab).not.toHaveProperty('pendingGeneration');
    expect(tab).not.toHaveProperty('pendingUrl');
    expect(tab).not.toHaveProperty('nativeLabel');
    expect(tab).not.toHaveProperty('liveGeneration');
    expect(tab).not.toHaveProperty('liveUrl');
    expect(tab).not.toHaveProperty('eventUrl');
    expect(tab).not.toHaveProperty('viewLive');
    expect(tab).not.toHaveProperty('navigationSnapshot');
  });
});
