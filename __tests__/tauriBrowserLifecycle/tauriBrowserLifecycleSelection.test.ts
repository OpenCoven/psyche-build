import { describe, it, expect } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  type BrowserNavigationTab,
  type BrowserProjectFixture,
  type ActiveDormantBrowserTabFixture,
  browserLifecycleHarness,
  browserNavigationDependencies,
} from './harness.js';

describe('Tauri native browser lifecycle', () => {
  it('serializes rapid same-tab navigation when the first succeeds and the second fails', async () => {
    let resolveFirst!: () => void;
    let rejectSecond!: (error: Error) => void;
    const fallbackTimers: Array<() => void> = [];
    let loadedCalls = 0;
    const commands: string[] = [];
    const nativeCalls: Array<{ command: string; url?: unknown }> = [];
    const project = { id: 'project-a' };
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
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      (command, args) => {
        commands.push(command);
        if (command !== 'browser_navigate') return Promise.resolve();
        nativeCalls.push({ command, url: args.url });
        if (args.url === 'https://first.example') {
          return new Promise<void>((resolve) => { resolveFirst = resolve; });
        }
        return new Promise<void>((_resolve, reject) => { rejectSecond = reject; });
      },
    );
    dependencies.setTimeout = (callback: () => void) => {
      fallbackTimers.push(callback);
      return fallbackTimers.length;
    };
    dependencies.markBrowserTabLoaded = () => {
      loadedCalls += 1;
      tab.loading = false;
    };
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    const first = navigateBrowser('https://first.example', { tabId: tab.id });
    const second = navigateBrowser('https://second.example', { tabId: tab.id });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(nativeCalls).toEqual([{
      command: 'browser_navigate',
      url: 'https://first.example',
    }]);

    resolveFirst();
    await expect(first).resolves.toBe(true);
    await Promise.resolve();
    expect(nativeCalls).toEqual([
      { command: 'browser_navigate', url: 'https://first.example' },
      { command: 'browser_navigate', url: 'https://second.example' },
    ]);

    rejectSecond(new Error('second navigation failed'));
    await expect(second).resolves.toBe(false);
    expect(tab).toMatchObject({
      created: false,
      loading: false,
      url: 'https://first.example',
      title: 'https://first.example',
      history: ['https://old.example', 'https://first.example'],
      historyIndex: 1,
    });
    expect(fallbackTimers).toHaveLength(0);
    fallbackTimers.forEach((callback) => callback());
    await Promise.resolve();
    expect(tab.loading).toBe(false);
    expect(loadedCalls).toBe(0);
    expect(commands).toContain('browser_destroy');
    expect(tab).not.toHaveProperty('generation');
    expect(tab).not.toHaveProperty('invalidationGeneration');
    expect(tab).not.toHaveProperty('navigationTail');
  });

  it('serializes rapid same-tab navigation when the first fails and the second succeeds', async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    const commands: string[] = [];
    const nativeCalls: Array<{ command: string; url?: unknown }> = [];
    const project = { id: 'project-a' };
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
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), browserNavigationDependencies(
      project,
      browser,
      tab,
      (command, args) => {
        commands.push(command);
        if (command !== 'browser_navigate') return Promise.resolve();
        nativeCalls.push({ command, url: args.url });
        if (args.url === 'https://first.example') {
          return new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
        }
        return new Promise<void>((resolve) => { resolveSecond = resolve; });
      },
    ));

    const first = navigateBrowser('https://first.example', { tabId: tab.id });
    const second = navigateBrowser('https://second.example', { tabId: tab.id });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(nativeCalls).toEqual([{
      command: 'browser_navigate',
      url: 'https://first.example',
    }]);

    rejectFirst(new Error('first navigation failed'));
    await expect(first).resolves.toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(nativeCalls).toEqual([
      { command: 'browser_navigate', url: 'https://first.example' },
      { command: 'browser_navigate', url: 'https://second.example' },
    ]);

    resolveSecond();
    await expect(second).resolves.toBe(true);
    expect(tab).toMatchObject({
      created: true,
      url: 'https://second.example',
      title: 'https://second.example',
      history: ['https://old.example', 'https://second.example'],
      historyIndex: 1,
    });
    expect(commands).toContain('browser_destroy');
    expect(tab).not.toHaveProperty('generation');
    expect(tab).not.toHaveProperty('invalidationGeneration');
    expect(tab).not.toHaveProperty('navigationTail');
  });

  it('keeps dormant restoration pending until native navigation creates the tab', async () => {
    let resolveNavigation!: () => void;
    const nativeNavigation = new Promise<void>((resolve) => {
      resolveNavigation = resolve;
    });
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://example.com',
      created: false,
      loading: false,
      title: 'Example',
      history: ['https://example.com', 'https://example.org'],
      historyIndex: 1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), browserNavigationDependencies(
      project,
      browser,
      tab,
      (command) => command === 'browser_navigate' ? nativeNavigation : Promise.resolve(),
    ));
    const restoreDormantBrowserTab = compileFunction<
      (value: typeof project, valueTab: BrowserNavigationTab) => Promise<boolean>
    >(functionSource(mainJs, 'restoreDormantBrowserTab'), {
      ...browserLifecycleHarness(),
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => null,
      navigateBrowser,
    });

    const restoration = restoreDormantBrowserTab(project, tab);
    let settled = false;
    restoration.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(tab.created).toBe(false);

    resolveNavigation();
    await expect(restoration).resolves.toBe(true);
    expect(tab.created).toBe(true);
    expect(tab.history).toEqual(['https://example.com', 'https://example.org']);
    expect(tab.historyIndex).toBe(1);
  });

  async function expectLatestDormantSelectionWins(
    completionOrder: ['tab-a' | 'tab-b', 'tab-a' | 'tab-b'],
  ) {
    const project = { id: 'project-a' };
    const pane = {
      id: 'web-pane',
      kind: 'web',
      projectId: project.id,
      worktreePath: '/workspace',
      closing: false,
      closeStarted: false,
    };
    const tabA: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://a.example',
      created: false,
      loading: false,
      title: 'A',
      history: ['https://a.example'],
      historyIndex: 0,
    };
    const tabB: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'https://b.example',
      created: false,
      loading: false,
      title: 'B',
      history: ['https://b.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tabA.id, tabs: [tabA, tabB] };
    const pending = new Map<string, () => void>();
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tabA,
      (command, args) => {
        if (command !== 'browser_navigate') return Promise.resolve();
        const tabId = String(args.label).split(':').at(-1) ?? '';
        return new Promise<void>((resolve) => { pending.set(tabId, resolve); });
      },
    );
    Object.assign(dependencies, {
      createBrowserPane: async () => pane,
      findBrowserPane: () => pane,
      findThread: () => pane,
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);
    const lifecycle = browserLifecycleHarness();
    const restoreDormantBrowserTab = compileFunction<
      (value: typeof project, tab: BrowserNavigationTab) => Promise<boolean>
    >(functionSource(mainJs, 'restoreDormantBrowserTab'), {
      ...lifecycle,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => pane,
      navigateBrowser,
    });
    const activateBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'activateBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => pane,
      ensureBrowserModel: () => browser,
      markActiveSurface: () => {},
      renderBrowserTabs: () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
      restoreDormantBrowserTab,
    });

    const activateA = activateBrowserTab(project, tabA.id);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(pending.has(tabA.id)).toBe(true);

    const activateB = activateBrowserTab(project, tabB.id);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(pending.has(tabB.id)).toBe(true);
    expect(browser.activeTabId).toBe(tabB.id);

    pending.get(completionOrder[0])?.();
    await Promise.resolve();
    pending.get(completionOrder[1])?.();
    await Promise.all([activateA, activateB]);

    expect(browser.activeTabId).toBe(tabB.id);
    expect(tabA.created).toBe(true);
    expect(tabB.created).toBe(true);
  }

  it('keeps dormant tab B selected when A restoration completes before B', async () => {
    await expectLatestDormantSelectionWins(['tab-a', 'tab-b']);
  });

  it('keeps dormant tab B selected when B restoration completes before A', async () => {
    await expectLatestDormantSelectionWins(['tab-b', 'tab-a']);
  });

  it.each([
    ['CLI', 'psyche'],
    ['agent', 'agent-copilot'],
  ])(
    'reports %s native navigation failure without writing into terminal output',
    async (_label, kind) => {
      const writes: string[] = [];
      const statuses: Array<[string, string]> = [];
      const project = { id: 'project-a' };
      const sourceThread = {
        id: `${kind}-a`,
        kind,
        projectId: project.id,
        worktreePath: '/workspace',
      };
      const tab: BrowserNavigationTab = {
        id: 'tab-a',
        url: 'https://old.example',
        created: true,
        loading: false,
        title: 'Saved title',
        history: ['https://old.example', 'https://older.example'],
        historyIndex: 1,
      };
      const browser = { activeTabId: tab.id, tabs: [tab] };
      const dependencies = browserNavigationDependencies(
        project,
        browser,
        tab,
        async (command) => {
          if (command === 'browser_navigate') throw new Error('native unavailable');
        },
      );
      const findBrowserPane = dependencies.findBrowserPane;
      dependencies.writeToActive = (text: string) => writes.push(text);
      dependencies.setStatus = (message: string, level: string) => {
        statuses.push([message, level]);
      };
      const navigateBrowserForContext = compileFunction<
        (url: string, context: Record<string, unknown>) => Promise<boolean>
      >(functionSource(mainJs, 'navigateBrowserForContext'), {
        ...dependencies,
        findThread: (id: string) => (
          id === sourceThread.id ? sourceThread : findBrowserPane()
        ),
      });

      await expect(navigateBrowserForContext('https://example.com', {
        project,
        projectId: project.id,
        worktreePath: '/workspace',
        sourceThread,
        tabId: tab.id,
      })).resolves.toBe(false);
      expect(tab).toMatchObject({
        created: false,
        loading: false,
        title: 'Saved title',
        url: 'https://old.example',
        history: ['https://old.example', 'https://older.example'],
        historyIndex: 1,
      });
      expect(writes).toEqual([]);
      expect(statuses).toEqual([
        ['browser navigation failed: native unavailable', 'error'],
      ]);
    },
  );

  it('bounds and sanitizes native navigation failure status text', async () => {
    const writes: string[] = [];
    const statuses: Array<[string, string]> = [];
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example',
      created: true,
      loading: false,
      title: 'Saved title',
      history: ['https://old.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const nativeMessage = 'native\r\n\t\u0000\u0085\u2028failure ' + 'x'.repeat(500);
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async (command) => {
        if (command === 'browser_navigate') throw new Error(nativeMessage);
      },
    );
    dependencies.writeToActive = (text: string) => writes.push(text);
    dependencies.setStatus = (message: string, level: string) => {
      statuses.push([message, level]);
    };
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    await expect(navigateBrowser('https://example.com', { tabId: tab.id })).resolves.toBe(false);

    expect(writes).toEqual([]);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.[0]).toMatch(/^browser navigation failed: native failure x+\.\.\.$/);
    expect(statuses[0]?.[0]).not.toMatch(/[\r\n\t\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(statuses[0]?.[0].length).toBeLessThanOrEqual(
      'browser navigation failed: '.length + 240,
    );
    expect(statuses[0]?.[1]).toBe('error');
  });

  it('does not report an error after successful native navigation', async () => {
    const writes: string[] = [];
    const statuses: Array<[string, string]> = [];
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'about:blank',
      created: false,
      loading: false,
      title: 'New tab',
      history: [],
      historyIndex: -1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async () => {},
    );
    dependencies.writeToActive = (text: string) => writes.push(text);
    dependencies.setStatus = (message: string, level: string) => {
      statuses.push([message, level]);
    };
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    await expect(navigateBrowser('https://example.com', { tabId: tab.id })).resolves.toBe(true);
    expect(writes).toEqual([]);
    expect(statuses).toEqual([]);
  });

  it('does not create or mutate tabs for an explicitly requested missing tab', async () => {
    const calls: string[] = [];
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example',
      created: false,
      loading: false,
      title: 'Old',
      history: ['https://old.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async (command) => { calls.push(command); },
    );
    dependencies.createBrowserPane = async () => {
      calls.push('create-pane');
      return {
        id: 'web-pane',
        kind: 'web',
        projectId: project.id,
        worktreePath: '/workspace',
        closing: false,
        closeStarted: false,
      };
    };
    dependencies.createBrowserTab = () => {
      calls.push('create-tab');
      return tab;
    };
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    await expect(navigateBrowser('https://example.com', { tabId: 'missing' })).resolves.toBe(false);
    expect(calls).toEqual([]);
    expect(browser).toEqual({ activeTabId: 'tab-a', tabs: [tab] });
    expect(tab).toMatchObject({
      created: false,
      loading: false,
      url: 'https://old.example',
      history: ['https://old.example'],
      historyIndex: 0,
    });
  });

  it('does not restore missing, blank, or already-created browser tabs', async () => {
    const restoreDormantBrowserTab = compileFunction<
      (project: unknown, tab: { created?: boolean; url?: string; id?: string } | null) => Promise<boolean>
    >(functionSource(mainJs, 'restoreDormantBrowserTab'), {
      ...browserLifecycleHarness(),
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => null,
      navigateBrowser: async () => { throw new Error('must not navigate'); },
    });

    await expect(restoreDormantBrowserTab({}, null)).resolves.toBe(false);
    await expect(restoreDormantBrowserTab({}, { id: 'created', url: 'https://example.com', created: true })).resolves.toBe(false);
    await expect(restoreDormantBrowserTab({}, { id: 'blank', url: 'about:blank', created: false })).resolves.toBe(false);
    await expect(restoreDormantBrowserTab({}, { id: 'missing-url', created: false })).resolves.toBe(false);
  });

  it('activates valid tabs and lazily restores dormant ones', async () => {
    const calls: string[] = [];
    const project: BrowserProjectFixture = {
      browsersByWorktree: {
        '/workspace': {
          activeTabId: 'old',
          tabs: [{ id: 'old', created: true }, { id: 'dormant', created: false }],
        },
      },
    };
    const activateBrowserTab = compileFunction<
      (project: BrowserProjectFixture, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'activateBrowserTab'), {
      ...browserLifecycleHarness(),
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => null,
      ensureBrowserModel: (value: typeof project) => value.browsersByWorktree['/workspace'],
      markActiveSurface: () => calls.push('surface'),
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
      restoreDormantBrowserTab: async (_: typeof project, tab: { id: string }) => {
        calls.push(`restore:${tab.id}`);
      },
    });

    await expect(activateBrowserTab(project, 'dormant')).resolves.toBe(true);
    await expect(activateBrowserTab(project, 'missing')).resolves.toBe(false);
    expect(project.browsersByWorktree['/workspace'].activeTabId).toBe('dormant');
    expect(calls).toEqual(['surface', 'render', 'sync', 'save', 'restore:dormant']);
  });

  it('restores an existing active dormant tab when reopening a browser pane', async () => {
    const calls: string[] = [];
    const project = { id: 'project-a' };
    const activeTab: ActiveDormantBrowserTabFixture = { id: 'tab-a', created: false, url: 'https://example.com' };
    const browser = { tabs: [activeTab], activeTabId: activeTab.id };
    const openBlankBrowserTab = compileFunction<
      (options?: { requireNew?: boolean }) => Promise<ActiveDormantBrowserTabFixture | null>
    >(functionSource(mainJs, 'openBlankBrowserTab'), {
      ...browserLifecycleHarness(),
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => null,
      createBrowserPane: async () => ({ id: 'web-pane' }),
      markActiveSurface: () => calls.push('surface'),
      ensureBrowserModel: () => browser,
      createBrowserTab: () => { throw new Error('must not create'); },
      browserStartTab: () => activeTab,
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      restoreDormantBrowserTab: async (_: typeof project, tab: typeof activeTab) => {
        calls.push(`restore:${tab.id}`);
        tab.created = true;
      },
      currentBrowserTab: () => activeTab,
      urlInput: { focus: () => calls.push('focus') },
    });

    await expect(openBlankBrowserTab()).resolves.toBe(activeTab);
    expect(calls).toEqual(['surface', 'render', 'sync', 'restore:tab-a', 'focus']);
  });

  describe('home page', () => {
    type Tab = {
      id: string; url: string; title?: string; created: boolean;
      history: string[]; historyIndex: number;
    };
    const HOME = mainJs.match(/var BROWSER_HOME_URL = "([^"]+)";/)?.[1] ?? '';
    const blank = (id: string): Tab => (
      { id, url: 'about:blank', title: 'New tab', created: false, history: [], historyIndex: -1 }
    );
    function harness(tabs: Tab[], existingPane: object | null = null) {
      const project = { id: 'project-a' };
      const browser = { tabs, activeTabId: tabs[0]?.id ?? null as string | null };
      const loaded: string[] = [];
      const tabTitle = compileFunction<(url: string) => string>(functionSource(mainJs, 'tabTitle'), {});
      const createBrowserTab = (_: unknown, url: string) => {
        const atHome = url !== 'about:blank';
        const tab: Tab = {
          id: `new-${tabs.length}`, url, title: tabTitle(url), created: false,
          history: atHome ? [url] : [], historyIndex: atHome ? 0 : -1,
        };
        tabs.push(tab);
        browser.activeTabId = tab.id;
        return tab;
      };
      const currentBrowserTab = () => (
        tabs.find((tab) => tab.id === browser.activeTabId) ?? tabs[0] ?? null
      );
      const shared = { ensureBrowserModel: () => browser, createBrowserTab, currentBrowserTab };
      const browserStartTab = compileFunction<(project: unknown, path: string) => Tab | null>(
        functionSource(mainJs, 'browserStartTab'),
        { ...shared, tabTitle, BROWSER_HOME_URL: HOME },
      );
      const open = compileFunction<(options?: { requireNew?: boolean }) => Promise<Tab | null>>(
        functionSource(mainJs, 'openBlankBrowserTab'),
        {
          ...browserLifecycleHarness(), ...shared, browserStartTab,
          activeProject: () => project,
          activeWorkspaceRoot: () => '/workspace',
          findBrowserPane: () => existingPane,
          createBrowserPane: async () => existingPane ?? { id: 'web-pane' },
          markActiveSurface: () => {}, renderBrowserTabs: () => {}, syncProjectBrowser: () => {},
          restoreDormantBrowserTab: async (_: unknown, tab: Tab) => {
            if (tab.url === 'about:blank') return false;
            loaded.push(tab.url);
            tab.created = true;
            return true;
          },
          urlInput: null,
        },
      );
      return { browser, loaded, open, start: () => browserStartTab(project, '/workspace') };
    }

    it('is OpenCoven.ai', () => {
      expect(HOME).toBe('https://opencoven.ai/');
    });

    it('opens first in a browser that has no tabs', async () => {
      const { browser, loaded, open } = harness([]);
      await open();
      expect(loaded).toEqual([HOME]);
      expect(browser.tabs.map((tab) => tab.url)).toEqual([HOME]);
    });

    it('opens in place of blank tabs that never went anywhere', async () => {
      const { browser, loaded, open } = harness([blank('a'), blank('b')]);
      await open();
      expect(loaded).toEqual([HOME]);
      expect(browser.tabs.map((tab) => tab.url)).toEqual([HOME, 'about:blank']);
      expect(browser.tabs[0]).toMatchObject({
        title: 'opencoven.ai', history: [HOME], historyIndex: 0,
      });
    });

    it('never replaces a page that was already open', () => {
      const page = {
        ...blank('page'), url: 'http://localhost:5173', history: ['http://localhost:5173'], historyIndex: 0,
      };
      const { browser, start } = harness([blank('a'), page]);
      expect(start()?.id).toBe('a');
      expect(browser.tabs.map((tab) => tab.url)).toEqual(['about:blank', 'http://localhost:5173']);
    });

    it('leaves tabs added afterwards blank', async () => {
      const home = { ...blank('home'), url: HOME, created: true, history: [HOME], historyIndex: 0 };
      const added = harness([home], { id: 'web-pane' });
      expect((await added.open())?.url).toBe('about:blank');
      expect(added.loaded).toEqual([]);

      // A caller that brings its own address gets a blank tab to load it in.
      const own = harness([]);
      expect((await own.open({ requireNew: true }))?.url).toBe('about:blank');
      expect(own.loaded).toEqual([]);
    });

    it('does not replace an address being typed when a page finishes loading', () => {
      const tab = { id: 'a', url: HOME, created: true, loading: false };
      const urlInput = { value: 'localhost:51' };
      const sync = (urlDraftTabId: string | null) => compileFunction<() => void>(
        functionSource(mainJs, 'syncUrlInput'),
        {
          currentBrowserTab: () => tab, urlInput, urlDraftTabId,
          previewEmpty: null, preview: null, updateBrowserControls: () => {},
        },
      )();
      sync('a');
      expect(urlInput.value).toBe('localhost:51');
      sync('other-tab');
      expect(urlInput.value).toBe(HOME);
      urlInput.value = 'localhost:51';
      sync(null);
      expect(urlInput.value).toBe(HOME);
    });
  });
});

it('a rejected navigation releases its queue without clearing a queued successor', async () => {
  const { queueBrowserNavigation } = await import(
    new URL('../../native/desktop/psyche-build-tauri/web/panes/browser-navigation.mjs', import.meta.url).href
  );
  const lifecycle = { operationGeneration: 0, pendingOperation: null, navigationTail: null };
  const first = queueBrowserNavigation(lifecycle, async () => { throw new Error('failed'); });
  const second = queueBrowserNavigation(lifecycle, async () => {
    expect(lifecycle.pendingOperation).toMatchObject({ id: 2 });
    return true;
  });
  await expect(first).rejects.toThrow('failed');
  await expect(second).resolves.toBe(true);
  await lifecycle.navigationTail;
  expect(lifecycle.pendingOperation).toBeNull();
});
