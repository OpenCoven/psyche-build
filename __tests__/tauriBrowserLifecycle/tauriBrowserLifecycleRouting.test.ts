import { describe, it, expect } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  type BrowserNavigationTab,
  type BrowserPaneThreadFixture,
  browserLifecycleHarness,
  browserNavigationDependencies,
} from './harness.js';

describe('project browser URL routing', () => {
  const worktreePath = '/repo-b/.worktrees/agent-b';
  const projectA = { id: 'project-a', root: '/repo-a', selectedWorktreePath: '/repo-a' };
  const projectB = { id: 'project-b', root: '/repo-b', selectedWorktreePath: worktreePath };
  const sourceThread = {
    id: 'agent-b',
    projectId: projectB.id,
    worktreePath,
  };

  it('activates a non-active source project without focusing its terminal and routes exact context', async () => {
    let active = projectA;
    const calls: unknown[] = [];
    const navigateProjectBrowserLink = compileFunction<
      (thread: typeof sourceThread, url: string) => Promise<boolean>
    >(functionSource(mainJs, 'navigateProjectBrowserLink'), {
      findThread: (id: string) => id === sourceThread.id ? sourceThread : null,
      findProject: (id: string) => id === projectB.id ? projectB : null,
      focusThread: async (id: string, options: unknown) => {
        calls.push(['focus', id, options]);
        active = projectB;
        return true;
      },
      activeProject: () => active,
      activeWorkspaceRoot: (project: typeof projectB) => project.selectedWorktreePath,
      navigateBrowserForContext: async (url: string, context: unknown) => {
        calls.push(['navigate', url, context]);
        return true;
      },
    });

    await expect(
      navigateProjectBrowserLink(sourceThread, 'https://example.test/docs'),
    ).resolves.toBe(true);
    expect(calls).toEqual([
      ['focus', sourceThread.id, { focusTerminal: false }],
      ['navigate', 'https://example.test/docs', {
        project: projectB,
        projectId: projectB.id,
        worktreePath,
        sourceThread,
      }],
    ]);
  });

  it.each([
    ['missing before focus', () => null, () => {}],
    [
      'replaced during focus',
      (state: { live: typeof sourceThread | null }) => state.live,
      (state: { live: typeof sourceThread | null }) => {
        state.live = { ...sourceThread };
      },
    ],
  ])('cancels when the source thread is %s', async (_label, findLive, duringFocus) => {
    const state: { live: typeof sourceThread | null } = {
      live: _label === 'missing before focus' ? null : sourceThread,
    };
    let navigations = 0;
    const navigateProjectBrowserLink = compileFunction<
      (thread: typeof sourceThread, url: string) => Promise<boolean>
    >(functionSource(mainJs, 'navigateProjectBrowserLink'), {
      findThread: () => findLive(state),
      findProject: () => projectB,
      focusThread: async () => {
        duringFocus(state);
        return true;
      },
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      navigateBrowserForContext: async () => {
        navigations += 1;
        return true;
      },
    });

    await expect(
      navigateProjectBrowserLink(sourceThread, 'https://example.test'),
    ).resolves.toBe(false);
    expect(navigations).toBe(0);
  });

  it('cancels when focus no longer owns the source project worktree', async () => {
    let navigations = 0;
    const navigateProjectBrowserLink = compileFunction<
      (thread: typeof sourceThread, url: string) => Promise<boolean>
    >(functionSource(mainJs, 'navigateProjectBrowserLink'), {
      findThread: () => sourceThread,
      findProject: () => projectB,
      focusThread: async () => true,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => '/repo-b/.worktrees/other',
      navigateBrowserForContext: async () => {
        navigations += 1;
        return true;
      },
    });

    await expect(
      navigateProjectBrowserLink(sourceThread, 'https://example.test'),
    ).resolves.toBe(false);
    expect(navigations).toBe(0);
  });

  it('focuses an existing browser pane from a maximized terminal before reusing its active tab', async () => {
    const lifecycle = browserLifecycleHarness();
    const tab: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const pane = {
      id: 'web-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath,
    };
    const nativeCalls: Array<[string, Record<string, unknown>]> = [];
    const layout = {
      focusedLeafId: 'terminal-leaf',
      maximizedLeafId: 'terminal-leaf',
    };
    let focusedPaneId = sourceThread.id;
    let browserSurfaceVisible = false;
    const focusCalls: unknown[] = [];
    let paneCreates = 0;
    let tabCreates = 0;
    const focusBrowserPaneForNavigation = compileFunction<
      (
        candidate: typeof pane,
        options: { alreadyFocused?: boolean; isCurrent: () => boolean },
      ) => Promise<boolean>
    >(functionSource(mainJs, 'focusBrowserPaneForNavigation'), {
      paneLayoutForThread: () => layout,
      focusThread: async (id: string, options: unknown) => {
        focusCalls.push([id, options]);
        focusedPaneId = id;
        layout.focusedLeafId = 'browser-leaf';
        layout.maximizedLeafId = 'browser-leaf';
        browserSurfaceVisible = true;
        return true;
      },
    });
    const dependencies = browserNavigationDependencies(
      projectB,
      browser,
      tab,
      async (command, args) => {
        nativeCalls.push([command, args]);
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => pane,
      findThread: () => pane,
      focusBrowserPaneForNavigation,
      createBrowserPane: async () => {
        paneCreates += 1;
        return pane;
      },
      createBrowserTab: () => {
        tabCreates += 1;
        return null;
      },
      visibleBrowserBounds: () => browserSurfaceVisible
        ? { x: 1, y: 2, w: 3, h: 4 }
        : null,
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);

    await expect(navigateBrowserForContext('https://example.test/docs', {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    })).resolves.toBe(true);

    expect(browser.tabs).toEqual([tab]);
    expect(browser.activeTabId).toBe(tab.id);
    expect(focusedPaneId).toBe(pane.id);
    expect(layout).toEqual({
      focusedLeafId: 'browser-leaf',
      maximizedLeafId: 'browser-leaf',
    });
    expect(focusCalls).toEqual([[
      pane.id,
      {
        focusTerminal: false,
        preserveFullscreenLeafId: 'terminal-leaf',
      },
    ]]);
    expect(paneCreates).toBe(0);
    expect(tabCreates).toBe(0);
    expect(nativeCalls).toEqual([[
      'browser_navigate',
      expect.objectContaining({
        label: `${projectB.id}:${tab.id}`,
        url: 'https://example.test/docs',
      }),
    ]]);
  });

  it('focuses an existing browser pane without maximizing a normal layout', async () => {
    const pane = {
      id: 'web-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath,
    };
    const layout = {
      focusedLeafId: 'terminal-leaf',
      maximizedLeafId: null,
    };
    const focusCalls: unknown[] = [];
    const focusBrowserPaneForNavigation = compileFunction<
      (
        candidate: typeof pane,
        options: { alreadyFocused?: boolean; isCurrent: () => boolean },
      ) => Promise<boolean>
    >(functionSource(mainJs, 'focusBrowserPaneForNavigation'), {
      paneLayoutForThread: () => layout,
      focusThread: async (id: string, options: unknown) => {
        focusCalls.push([id, options]);
        layout.focusedLeafId = 'browser-leaf';
        return true;
      },
    });

    await expect(focusBrowserPaneForNavigation(pane, {
      isCurrent: () => true,
    })).resolves.toBe(true);
    expect(layout).toEqual({
      focusedLeafId: 'browser-leaf',
      maximizedLeafId: null,
    });
    expect(focusCalls).toEqual([[
      pane.id,
      { focusTerminal: false },
    ]]);
  });

  it('cancels when an existing browser pane closes during navigation focus', async () => {
    const lifecycle = browserLifecycleHarness();
    const tab: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const pane = {
      id: 'web-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath,
      closing: false,
    };
    let nativeNavigations = 0;
    const focusBrowserPaneForNavigation = compileFunction<
      (
        candidate: typeof pane,
        options: { alreadyFocused?: boolean; isCurrent: () => boolean },
      ) => Promise<boolean>
    >(functionSource(mainJs, 'focusBrowserPaneForNavigation'), {
      paneLayoutForThread: () => ({
        focusedLeafId: 'terminal-leaf',
        maximizedLeafId: 'terminal-leaf',
      }),
      focusThread: async () => {
        pane.closing = true;
        return true;
      },
    });
    const dependencies = browserNavigationDependencies(
      projectB,
      browser,
      tab,
      async (command) => {
        if (command === 'browser_navigate') nativeNavigations += 1;
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => pane,
      findThread: () => pane,
      focusBrowserPaneForNavigation,
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);

    await expect(navigateBrowserForContext('https://example.test/docs', {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    })).resolves.toBe(false);
    expect(nativeNavigations).toBe(0);
  });

  it('creates a missing exact pane and tab once before navigating', async () => {
    const lifecycle = browserLifecycleHarness();
    const browser: { activeTabId: string | null; tabs: BrowserNavigationTab[] } = {
      activeTabId: null,
      tabs: [],
    };
    const placeholder: BrowserNavigationTab = {
      id: 'unused',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    let pane: BrowserPaneThreadFixture | null = null;
    let paneCreates = 0;
    let navigationFocuses = 0;
    let directFocuses = 0;
    let tabCreates = 0;
    const nativeCalls: Array<[string, Record<string, unknown>]> = [];
    const focusBrowserPaneForNavigation = compileFunction<
      (
        pane: BrowserPaneThreadFixture,
        options: { alreadyFocused?: boolean; isCurrent: () => boolean },
      ) => Promise<boolean>
    >(functionSource(mainJs, 'focusBrowserPaneForNavigation'), {
      paneLayoutForThread: () => {
        throw new Error('newly created panes should not resolve focus twice');
      },
      focusThread: async () => {
        directFocuses += 1;
        return true;
      },
    });
    const dependencies = browserNavigationDependencies(
      projectB,
      browser as { activeTabId: string; tabs: BrowserNavigationTab[] },
      placeholder,
      async (command, args) => {
        nativeCalls.push([command, args]);
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => pane,
      findThread: (id: string) => pane && pane.id === id ? pane : null,
      focusBrowserPaneForNavigation: async (
        candidate: BrowserPaneThreadFixture,
        options: { alreadyFocused?: boolean; isCurrent: () => boolean },
      ) => {
        navigationFocuses += 1;
        expect(options.alreadyFocused).toBe(true);
        return focusBrowserPaneForNavigation(candidate, options);
      },
      createBrowserPane: async (project: typeof projectB, options: { worktreePath: string }) => {
        paneCreates += 1;
        expect(project).toBe(projectB);
        expect(options.worktreePath).toBe(worktreePath);
        pane = {
          id: 'web-b',
          kind: 'web',
          projectId: projectB.id,
          worktreePath,
        };
        return pane;
      },
      createBrowserTab: (
        project: typeof projectB,
        url: string,
        activate: boolean,
        exactWorktreePath: string,
      ) => {
        tabCreates += 1;
        expect([project, url, activate, exactWorktreePath]).toEqual([
          projectB,
          'about:blank',
          true,
          worktreePath,
        ]);
        const tab: BrowserNavigationTab = {
          id: 'tab-b',
          url: 'about:blank',
          created: false,
          loading: false,
          title: 'New tab',
          history: [],
          historyIndex: -1,
        };
        browser.tabs.push(tab);
        browser.activeTabId = tab.id;
        return tab;
      },
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);

    await expect(navigateBrowserForContext('https://example.test/docs', {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    })).resolves.toBe(true);

    expect(paneCreates).toBe(1);
    expect(navigationFocuses).toBe(1);
    expect(directFocuses).toBe(0);
    expect(tabCreates).toBe(1);
    expect(browser.tabs).toHaveLength(1);
    expect(nativeCalls).toHaveLength(1);
  });

  it('serializes parallel URL clicks while creating a missing pane and tab', async () => {
    const lifecycle = browserLifecycleHarness();
    const browser: { activeTabId: string | null; tabs: BrowserNavigationTab[] } = {
      activeTabId: null,
      tabs: [],
    };
    const placeholder: BrowserNavigationTab = {
      id: 'unused',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    const panes: BrowserPaneThreadFixture[] = [];
    let paneCreationStarted!: () => void;
    let releasePaneCreation!: () => void;
    const paneCreationEntered = new Promise<void>((resolve) => {
      paneCreationStarted = resolve;
    });
    const paneCreationGate = new Promise<void>((resolve) => {
      releasePaneCreation = resolve;
    });
    let firstNavigationStarted!: () => void;
    let releaseFirstNavigation!: () => void;
    const firstNavigationEntered = new Promise<void>((resolve) => {
      firstNavigationStarted = resolve;
    });
    const firstNavigationGate = new Promise<void>((resolve) => {
      releaseFirstNavigation = resolve;
    });
    const nativeUrls: string[] = [];
    let activeNavigations = 0;
    let maxActiveNavigations = 0;
    let tabCreates = 0;
    const dependencies = browserNavigationDependencies(
      projectB,
      browser as { activeTabId: string; tabs: BrowserNavigationTab[] },
      placeholder,
      async (command, args) => {
        if (command !== 'browser_navigate') return;
        nativeUrls.push(String(args.url));
        activeNavigations += 1;
        maxActiveNavigations = Math.max(maxActiveNavigations, activeNavigations);
        if (args.url === 'https://first.example') {
          firstNavigationStarted();
          await firstNavigationGate;
        }
        activeNavigations -= 1;
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      browserCreationFlights: new Map(),
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => panes[0] || null,
      findThread: (id: string) => panes.find((pane) => pane.id === id) || null,
      focusBrowserPaneForNavigation: async () => true,
      createBrowserPane: async () => {
        paneCreationStarted();
        await paneCreationGate;
        const pane = {
          id: `web-${panes.length + 1}`,
          kind: 'web',
          projectId: projectB.id,
          worktreePath,
        };
        panes.push(pane);
        return pane;
      },
      createBrowserTab: () => {
        tabCreates += 1;
        const tab: BrowserNavigationTab = {
          id: `tab-${tabCreates}`,
          url: 'about:blank',
          created: false,
          loading: false,
          title: 'New tab',
          history: [],
          historyIndex: -1,
        };
        browser.tabs.push(tab);
        browser.activeTabId = tab.id;
        return tab;
      },
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);
    const context = {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    };

    const first = navigateBrowserForContext('https://first.example', context);
    await paneCreationEntered;
    const second = navigateBrowserForContext('https://second.example', context);
    await Promise.resolve();
    await Promise.resolve();

    expect(panes).toHaveLength(0);
    releasePaneCreation();
    await firstNavigationEntered;
    await Promise.resolve();
    expect(nativeUrls).toEqual(['https://first.example']);
    releaseFirstNavigation();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(panes).toHaveLength(1);
    expect(browser.tabs).toHaveLength(1);
    expect(tabCreates).toBe(1);
    expect(maxActiveNavigations).toBe(1);
    expect(nativeUrls).toEqual([
      'https://first.example',
      'https://second.example',
    ]);
  });

  it('serializes parallel URL clicks while creating a tab in an empty pane', async () => {
    const lifecycle = browserLifecycleHarness();
    const browser: { activeTabId: string | null; tabs: BrowserNavigationTab[] } = {
      activeTabId: null,
      tabs: [],
    };
    const placeholder: BrowserNavigationTab = {
      id: 'unused',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    const pane = {
      id: 'web-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath,
    };
    let focusStarted!: () => void;
    let releaseFocus!: () => void;
    const focusEntered = new Promise<void>((resolve) => {
      focusStarted = resolve;
    });
    const focusGate = new Promise<void>((resolve) => {
      releaseFocus = resolve;
    });
    let firstNavigationStarted!: () => void;
    let releaseFirstNavigation!: () => void;
    const firstNavigationEntered = new Promise<void>((resolve) => {
      firstNavigationStarted = resolve;
    });
    const firstNavigationGate = new Promise<void>((resolve) => {
      releaseFirstNavigation = resolve;
    });
    let focusCalls = 0;
    let tabCreates = 0;
    const nativeUrls: string[] = [];
    let activeNavigations = 0;
    let maxActiveNavigations = 0;
    const dependencies = browserNavigationDependencies(
      projectB,
      browser as { activeTabId: string; tabs: BrowserNavigationTab[] },
      placeholder,
      async (command, args) => {
        if (command !== 'browser_navigate') return;
        nativeUrls.push(String(args.url));
        activeNavigations += 1;
        maxActiveNavigations = Math.max(maxActiveNavigations, activeNavigations);
        if (args.url === 'https://first.example') {
          firstNavigationStarted();
          await firstNavigationGate;
        }
        activeNavigations -= 1;
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      browserCreationFlights: new Map(),
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => pane,
      findThread: () => pane,
      focusBrowserPaneForNavigation: async () => {
        focusCalls += 1;
        focusStarted();
        await focusGate;
        return true;
      },
      createBrowserPane: async () => {
        throw new Error('existing pane should be reused');
      },
      createBrowserTab: () => {
        tabCreates += 1;
        const tab: BrowserNavigationTab = {
          id: `tab-${tabCreates}`,
          url: 'about:blank',
          created: false,
          loading: false,
          title: 'New tab',
          history: [],
          historyIndex: -1,
        };
        browser.tabs.push(tab);
        browser.activeTabId = tab.id;
        return tab;
      },
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);
    const context = {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    };

    const first = navigateBrowserForContext('https://first.example', context);
    await focusEntered;
    const second = navigateBrowserForContext('https://second.example', context);
    await Promise.resolve();
    await Promise.resolve();

    expect(focusCalls).toBe(1);
    releaseFocus();
    await firstNavigationEntered;
    await Promise.resolve();
    expect(nativeUrls).toEqual(['https://first.example']);
    releaseFirstNavigation();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(browser.tabs).toHaveLength(1);
    expect(tabCreates).toBe(1);
    expect(maxActiveNavigations).toBe(1);
    expect(nativeUrls).toEqual([
      'https://first.example',
      'https://second.example',
    ]);
  });

  it('keeps a newly created browser pane fullscreen when opened from fullscreen', async () => {
    const project = { ...projectB };
    let layout: {
      root: Record<string, unknown>;
      focusedLeafId: string;
      maximizedLeafId?: string | null;
    } = {
      root: { terminal: true },
      focusedLeafId: 'terminal-leaf',
      maximizedLeafId: 'terminal-leaf',
    };
    let browserPane: BrowserPaneThreadFixture | null = null;
    let focusOptions: Record<string, unknown> | undefined;
    const createBrowserPane = compileFunction<
      (
        exactProject: typeof project,
        options: { worktreePath: string },
      ) => Promise<BrowserPaneThreadFixture | null>
    >(functionSource(mainJs, 'createBrowserPane'), {
      activeProject: () => project,
      activeWorkspaceRoot: () => worktreePath,
      showTerminalView: async () => true,
      paneLayoutFor: () => layout,
      findBrowserPane: () => browserPane,
      browserPaneIsClosing: () => false,
      requestAnimationFrame: (callback: () => void) => callback(),
      makeThreadId: () => 'web-b',
      prepareBrowserPanePlacement: () => ({
        key: 'layout',
        value: {
          root: { terminal: true, browser: true },
          focusedLeafId: 'browser-leaf',
        },
      }),
      commitPanePlacement: (placement: { value: typeof layout }) => {
        layout = placement.value;
      },
      state: { threads: [] as BrowserPaneThreadFixture[] },
      noteStatusActivity: () => {},
      mountBrowserPane: (pane: BrowserPaneThreadFixture) => {
        browserPane = pane;
      },
      focusThread: async (_id: string, options: Record<string, unknown>) => {
        focusOptions = options;
        layout.focusedLeafId = 'browser-leaf';
        if (options.preserveFullscreenLeafId === 'terminal-leaf') {
          layout.maximizedLeafId = 'browser-leaf';
        }
        return true;
      },
      refreshSidebar: () => {},
      refreshTabs: () => {},
      setStatus: () => {},
    });

    const createdPane = await createBrowserPane(project, { worktreePath });
    expect(createdPane).toBe(browserPane);
    expect(focusOptions).toEqual({
      focusTerminal: false,
      preserveFullscreenLeafId: 'terminal-leaf',
    });
    expect(layout.focusedLeafId).toBe('browser-leaf');
    expect(layout.maximizedLeafId).toBe('browser-leaf');
  });

  it.each(['', '   ', 'not a URL'])(
    'rejects %j before pane, tab, focus, or native side effects',
    async (rawUrl) => {
      const calls: string[] = [];
      const normaliseUrl = compileFunction<
        (value: string) => string
      >(functionSource(mainJs, 'normaliseUrl'), {});
      const navigateBrowser = compileFunction<
        (url: string) => Promise<boolean>
      >(functionSource(mainJs, 'navigateBrowser'), {
        normaliseUrl,
        activeProject: () => {
          calls.push('active-project');
          return projectB;
        },
        navigateBrowserForContext: async () => {
          calls.push('active-navigation');
          return true;
        },
      });
      const navigateProjectBrowserLink = compileFunction<
        (thread: typeof sourceThread, url: string) => Promise<boolean>
      >(functionSource(mainJs, 'navigateProjectBrowserLink'), {
        normaliseUrl,
        findThread: () => {
          calls.push('thread');
          return sourceThread;
        },
        findProject: () => {
          calls.push('project');
          return projectB;
        },
        focusThread: async () => {
          calls.push('focus');
          return true;
        },
        navigateBrowserForContext: async () => {
          calls.push('project-navigation');
          return true;
        },
      });
      const navigateBrowserForContext = compileFunction<
        (url: string, context: Record<string, unknown>) => Promise<boolean>
      >(functionSource(mainJs, 'navigateBrowserForContext'), {
        normaliseUrl,
        ensureBrowserModel: () => {
          calls.push('model');
          return { activeTabId: null, tabs: [] };
        },
        findBrowserPane: () => {
          calls.push('pane');
          return null;
        },
        createBrowserPane: async () => {
          calls.push('create-pane');
          return null;
        },
        createBrowserTab: () => {
          calls.push('create-tab');
          return null;
        },
        invoke: async () => {
          calls.push('native');
        },
      });

      await expect(navigateBrowser(rawUrl)).resolves.toBe(false);
      await expect(
        navigateProjectBrowserLink(sourceThread, rawUrl),
      ).resolves.toBe(false);
      await expect(navigateBrowserForContext(rawUrl, {
        project: projectB,
        projectId: projectB.id,
        worktreePath,
      })).resolves.toBe(false);
      expect(calls).toEqual([]);
    },
  );

  it('cancels after pane creation when the source is replaced or scope switches', async () => {
    const lifecycle = browserLifecycleHarness();
    const browser: { activeTabId: string | null; tabs: BrowserNavigationTab[] } = {
      activeTabId: null,
      tabs: [],
    };
    const placeholder: BrowserNavigationTab = {
      id: 'unused',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    let active = projectB;
    let liveSource: typeof sourceThread | null = sourceThread;
    let pane: BrowserPaneThreadFixture | null = null;
    let tabCreates = 0;
    let nativeNavigations = 0;
    const dependencies = browserNavigationDependencies(
      projectB,
      browser as { activeTabId: string; tabs: BrowserNavigationTab[] },
      placeholder,
      async (command) => {
        if (command === 'browser_navigate') nativeNavigations += 1;
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => active,
      activeWorkspaceRoot: (project: typeof projectB) => project.selectedWorktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => pane,
      findThread: (id: string) => id === sourceThread.id ? liveSource : pane,
      createBrowserPane: async () => {
        pane = {
          id: 'web-b',
          kind: 'web',
          projectId: projectB.id,
          worktreePath,
        };
        liveSource = { ...sourceThread };
        active = projectA;
        return pane;
      },
      createBrowserTab: () => {
        tabCreates += 1;
        return null;
      },
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);

    await expect(navigateBrowserForContext('https://example.test', {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
      sourceThread,
    })).resolves.toBe(false);
    expect(tabCreates).toBe(0);
    expect(nativeNavigations).toBe(0);
  });

  it.each(['source replacement', 'project switch'])(
    'discards native navigation after an in-flight %s',
    async (staleReason) => {
      const lifecycle = browserLifecycleHarness();
      const tab: BrowserNavigationTab = {
        id: 'tab-b',
        url: 'https://old.example',
        created: true,
        loading: false,
        title: 'Old',
        history: ['https://old.example'],
        historyIndex: 0,
      };
      const browser = { activeTabId: tab.id, tabs: [tab] };
      const pane = {
        id: 'web-b',
        kind: 'web',
        projectId: projectB.id,
        worktreePath,
      };
      let liveSource: typeof sourceThread | null = sourceThread;
      let active = projectB;
      const state = { activeProjectId: projectB.id };
      let resolveNavigation!: () => void;
      const nativeCalls: string[] = [];
      const dependencies = browserNavigationDependencies(
        projectB,
        browser,
        tab,
        async (command) => {
          nativeCalls.push(command);
          if (command === 'browser_navigate') {
            await new Promise<void>((resolve) => {
              resolveNavigation = resolve;
            });
          }
        },
        lifecycle,
      );
      Object.assign(dependencies, {
        state,
        findProject: () => projectB,
        activeProject: () => active,
        activeWorkspaceRoot: () => worktreePath,
        ensureBrowserModel: () => browser,
        findBrowserPane: () => pane,
        findThread: (id: string) => id === sourceThread.id ? liveSource : pane,
      });
      const navigateBrowserForContext = compileFunction<
        (url: string, context: Record<string, unknown>) => Promise<boolean>
      >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);

      const navigation = navigateBrowserForContext('https://example.test', {
        project: projectB,
        projectId: projectB.id,
        worktreePath,
        sourceThread,
      });
      await Promise.resolve();
      await Promise.resolve();
      if (staleReason === 'source replacement') {
        liveSource = { ...sourceThread };
      } else {
        active = projectA;
        state.activeProjectId = projectA.id;
      }
      resolveNavigation();

      await expect(navigation).resolves.toBe(false);
      expect(nativeCalls).toEqual(['browser_navigate', 'browser_destroy']);
      expect(tab).toMatchObject({
        created: false,
        loading: false,
        url: 'https://old.example',
        title: 'Old',
      });
    },
  );

  it('does not navigate a closing pane or active tab', async () => {
    const lifecycle = browserLifecycleHarness();
    const tab: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const pane = {
      id: 'web-b',
      kind: 'web',
      projectId: projectB.id,
      worktreePath,
      closing: true,
    };
    let nativeNavigations = 0;
    const dependencies = browserNavigationDependencies(
      projectB,
      browser,
      tab,
      async (command) => {
        if (command === 'browser_navigate') nativeNavigations += 1;
      },
      lifecycle,
    );
    Object.assign(dependencies, {
      state: { activeProjectId: projectB.id },
      findProject: () => projectB,
      activeProject: () => projectB,
      activeWorkspaceRoot: () => worktreePath,
      ensureBrowserModel: () => browser,
      findBrowserPane: () => pane,
      findThread: () => pane,
    });
    const navigateBrowserForContext = compileFunction<
      (url: string, context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowserForContext'), dependencies);

    await expect(navigateBrowserForContext('https://example.test', {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    })).resolves.toBe(false);

    pane.closing = false;
    lifecycle.browserTabLifecycle(tab).closing = true;
    await expect(navigateBrowserForContext('https://example.test', {
      project: projectB,
      projectId: projectB.id,
      worktreePath,
    })).resolves.toBe(false);
    expect(nativeNavigations).toBe(0);
  });

  it('creates browser panes for an explicit worktree path', () => {
    expect(functionSource(mainJs, 'createBrowserPane')).toContain(
      'options.worktreePath || activeWorkspaceRoot(project)',
    );
  });
});
