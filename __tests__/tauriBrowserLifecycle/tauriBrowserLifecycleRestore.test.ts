import { describe, it, expect } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  type BrowserNavigationTab,
  type DormantBrowserTabFixture,
  type PersistedBrowserTabFixture,
  browserLifecycleHarness,
  browserNavigationDependencies,
  pendingSelectedTabLifecycleHarness,
  browserNativeEventHandlers,
} from './harness.js';

describe('Tauri native browser lifecycle', () => {
  it('hydrates persisted browser tabs as dormant and restores an inactive tab on activation', async () => {
    const sanitizeBrowserModel = compileFunction<
      (saved: { tabs: PersistedBrowserTabFixture[]; activeTabId: string }) => {
        tabs: PersistedBrowserTabFixture[];
        activeTabId: string;
      }
    >(functionSource(mainJs, 'sanitizeBrowserModel'), {
      HARD_MAX_BROWSER_TABS_PER_PROJECT: 8,
      makeBrowserTabId: () => 'generated-tab',
      tabTitle: (url: string) => url,
      clampInt: (value: number) => value,
    });
    const browser = sanitizeBrowserModel({
      activeTabId: 'tab-a',
      tabs: [
        {
          id: 'tab-a',
          url: 'https://example.com',
          title: 'Example',
          history: ['https://example.com'],
          historyIndex: 0,
          created: true,
          loading: true,
        },
        {
          id: 'tab-b',
          url: 'https://example.org/current',
          title: 'Current page',
          history: ['https://example.org', 'https://example.org/current'],
          historyIndex: 1,
          created: true,
          loading: true,
        },
      ],
    });

    expect(browser).toEqual({
      activeTabId: 'tab-a',
      tabs: [
        {
          id: 'tab-a',
          url: 'https://example.com',
          title: 'Example',
          history: ['https://example.com'],
          historyIndex: 0,
          created: false,
          loading: false,
        },
        {
          id: 'tab-b',
          url: 'https://example.org/current',
          title: 'Current page',
          history: ['https://example.org', 'https://example.org/current'],
          historyIndex: 1,
          created: false,
          loading: false,
        },
      ],
    });

    const project = { browsersByWorktree: { '/workspace': browser } };
    const calls: string[] = [];
    const activateBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'activateBrowserTab'), {
      ...browserLifecycleHarness(),
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => null,
      ensureBrowserModel: () => browser,
      markActiveSurface: () => calls.push('surface'),
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
      restoreDormantBrowserTab: async (_: typeof project, tab: PersistedBrowserTabFixture) => {
        calls.push(`restore:${tab.id}:${tab.url}`);
        tab.created = true;
        return true;
      },
    });

    await expect(activateBrowserTab(project, 'tab-b')).resolves.toBe(true);
    expect(browser.activeTabId).toBe('tab-b');
    expect(calls).toEqual([
      'surface',
      'render',
      'sync',
      'save',
      'restore:tab-b:https://example.org/current',
    ]);
    expect(browser.tabs[1]).toMatchObject({
      created: true,
      title: 'Current page',
      history: ['https://example.org', 'https://example.org/current'],
      historyIndex: 1,
    });
  });

  it('restores saved dormant URLs without changing their browser history', async () => {
    const navigations: Array<[string, Record<string, unknown>]> = [];
    const tab: DormantBrowserTabFixture = {
      id: 'tab-a',
      url: 'https://example.com',
      created: false,
      history: ['https://example.com', 'https://example.org'],
      historyIndex: 1,
    };
    const restoreDormantBrowserTab = compileFunction<
      (project: unknown, tab: DormantBrowserTabFixture) => Promise<boolean>
    >(functionSource(mainJs, 'restoreDormantBrowserTab'), {
      ...browserLifecycleHarness(),
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => null,
      navigateBrowser: async (url: string, options: Record<string, unknown>) => {
        navigations.push([url, options]);
        await Promise.resolve();
        tab.created = true;
        return true;
      },
    });

    await expect(restoreDormantBrowserTab({}, tab)).resolves.toBe(true);
    expect(navigations).toEqual([[
      'https://example.com',
      { tabId: 'tab-a', preserveHistory: true },
    ]]);
    expect(tab.history).toEqual(['https://example.com', 'https://example.org']);
    expect(tab.historyIndex).toBe(1);
  });

  it('waits for deferred native browser navigation before resolving successfully', async () => {
    let resolveNavigation!: () => void;
    const nativeNavigation = new Promise<void>((resolve) => {
      resolveNavigation = resolve;
    });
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
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), browserNavigationDependencies(
      project,
      browser,
      tab,
      (command) => {
        calls.push(command);
        return command === 'browser_navigate' ? nativeNavigation : Promise.resolve();
      },
    ));

    const navigation = navigateBrowser('https://example.com', { tabId: tab.id });
    let settled = false;
    navigation.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toEqual(['browser_navigate']);
    expect(settled).toBe(false);
    expect(tab).toMatchObject({ created: false, url: 'https://old.example' });

    resolveNavigation();
    await expect(navigation).resolves.toBe(true);
    expect(tab).toMatchObject({ created: true, url: 'https://example.com' });
    expect(tab.history).toEqual(['https://old.example', 'https://example.com']);
  });

  it('retires delayed active-tab reuse when the user switches tabs before completion', async () => {
    let resolveNavigation!: () => void;
    const calls: string[] = [];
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
    const successor: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'https://successor.example',
      created: true,
      loading: false,
      title: 'Successor',
      history: ['https://successor.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab, successor] };
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      (command) => {
        calls.push(command);
        return command === 'browser_navigate'
          ? new Promise<void>((resolve) => { resolveNavigation = resolve; })
          : Promise.resolve();
      },
    );
    dependencies.browserNavigationIsCurrent = compileFunction(
      functionSource(mainJs, 'browserNavigationIsCurrent'),
      dependencies,
    );
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    const navigation = navigateBrowser('https://new.example', {});
    await Promise.resolve();
    await Promise.resolve();
    browser.activeTabId = successor.id;
    resolveNavigation();

    await expect(navigation).resolves.toBe(false);
    expect(browser.activeTabId).toBe(successor.id);
    expect(tab).toMatchObject({
      created: false,
      loading: false,
      url: 'https://old.example',
      title: 'Old title',
      history: ['https://old.example'],
      historyIndex: 0,
    });
    expect(successor).toMatchObject({
      created: true,
      url: 'https://successor.example',
      title: 'Successor',
    });
    expect(calls).toEqual(['browser_navigate', 'browser_destroy']);
  });

  it('keeps explicit tab navigation semantics after a delayed tab switch', async () => {
    let resolveNavigation!: () => void;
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
    const successor: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'https://successor.example',
      created: true,
      loading: false,
      title: 'Successor',
      history: ['https://successor.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab, successor] };
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      (command) => command === 'browser_navigate'
        ? new Promise<void>((resolve) => { resolveNavigation = resolve; })
        : Promise.resolve(),
    );
    dependencies.browserNavigationIsCurrent = compileFunction(
      functionSource(mainJs, 'browserNavigationIsCurrent'),
      dependencies,
    );
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    const navigation = navigateBrowser('https://new.example', { tabId: tab.id });
    await Promise.resolve();
    await Promise.resolve();
    browser.activeTabId = successor.id;
    resolveNavigation();

    await expect(navigation).resolves.toBe(true);
    expect(browser.activeTabId).toBe(successor.id);
    expect(tab).toMatchObject({
      created: true,
      loading: false,
      url: 'https://new.example',
      title: 'https://new.example',
      history: ['https://old.example', 'https://new.example'],
      historyIndex: 1,
    });
  });

  it('dispatches queued explicit navigation offscreen after its tab becomes inactive', async () => {
    let releaseQueue!: () => void;
    const queuedBehind = new Promise<void>((resolve) => { releaseQueue = resolve; });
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
    const successor: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'https://successor.example',
      created: true,
      loading: false,
      title: 'Successor',
      history: ['https://successor.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab, successor] };
    const lifecycle = browserLifecycleHarness();
    lifecycle.browserTabLifecycle(tab).navigationTail = queuedBehind;
    const navigations: Record<string, unknown>[] = [];
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async (command, args) => {
        if (command === 'browser_navigate') navigations.push(args);
      },
      lifecycle,
    );
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    const navigation = navigateBrowser('https://queued.example', { tabId: tab.id });
    browser.activeTabId = successor.id;
    releaseQueue();

    await expect(navigation).resolves.toBe(true);
    expect(browser.activeTabId).toBe(successor.id);
    expect(navigations).toEqual([
      expect.objectContaining({
        label: 'project-a:tab-a',
        url: 'https://queued.example',
        x: -10000,
        y: -10000,
        w: 1,
        h: 1,
      }),
    ]);
    expect(tab).toMatchObject({ created: true, url: 'https://queued.example' });
  });

  it('restores an active tab reselected while stale navigation cleanup destroys its view', async () => {
    let resolveNavigation!: () => void;
    let resolveDestroy!: () => void;
    let signalDestroyStarted!: () => void;
    const destroyStarted = new Promise<void>((resolve) => { signalDestroyStarted = resolve; });
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example',
      created: true,
      loading: false,
      title: 'Old title',
      history: ['https://old.example'],
      historyIndex: 0,
    };
    const successor: BrowserNavigationTab = {
      id: 'tab-b',
      url: 'https://successor.example',
      created: true,
      loading: false,
      title: 'Successor',
      history: ['https://successor.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab, successor] };
    const lifecycle = browserLifecycleHarness();
    const calls: string[] = [];
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async (command) => {
        calls.push(command);
        if (command === 'browser_navigate') {
          return new Promise<void>((resolve) => { resolveNavigation = resolve; });
        }
        if (command === 'browser_destroy') {
          signalDestroyStarted();
          return new Promise<void>((resolve) => { resolveDestroy = resolve; });
        }
      },
      lifecycle,
    );
    dependencies.browserNavigationIsCurrent = compileFunction(
      functionSource(mainJs, 'browserNavigationIsCurrent'),
      dependencies,
    );
    dependencies.discardObsoleteBrowserNavigation = compileFunction(
      functionSource(mainJs, 'discardObsoleteBrowserNavigation'),
      dependencies,
    );
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);
    const activateBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'activateBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      ensureBrowserModel: () => browser,
      findBrowserPane: dependencies.findBrowserPane,
      markActiveSurface: () => calls.push('surface'),
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
      restoreDormantBrowserTab: async (_value: typeof project, valueTab: BrowserNavigationTab) => {
        calls.push(`restore:${valueTab.id}`);
        expect(valueTab.created).toBe(false);
        valueTab.created = true;
        return true;
      },
    });

    const navigation = navigateBrowser('https://new.example', {});
    await Promise.resolve();
    browser.activeTabId = successor.id;
    resolveNavigation();
    await destroyStarted;

    const activation = activateBrowserTab(project, tab.id);
    let activationSettled = false;
    activation.then(() => { activationSettled = true; });
    await Promise.resolve();

    expect(browser.activeTabId).toBe(tab.id);
    expect(tab.created).toBe(false);
    expect(activationSettled).toBe(false);
    expect(calls).not.toContain('restore:tab-a');

    resolveDestroy();
    await expect(navigation).resolves.toBe(false);
    await expect(activation).resolves.toBe(true);

    expect(browser.activeTabId).toBe(tab.id);
    expect(tab).toMatchObject({
      created: true,
      loading: false,
      url: 'https://old.example',
      title: 'Old title',
      history: ['https://old.example'],
      historyIndex: 0,
    });
    expect(calls).toContain('restore:tab-a');
    expect(lifecycle.browserTabLifecycle(tab).cleanupOperation).toBeNull();
  });

  it('restores a selected tab once when navigation fails after selection but before cleanup starts', async () => {
    const harness = pendingSelectedTabLifecycleHarness();
    const navigation = harness.navigateBrowser('https://new.example', { tabId: harness.tab.id });
    await Promise.resolve();
    harness.browser.activeTabId = harness.successor.id;

    const activations = [
      harness.activateBrowserTab(harness.project, harness.tab.id),
      harness.activateBrowserTab(harness.project, harness.tab.id),
    ];
    let activationSettled = false;
    Promise.all(activations).then(() => { activationSettled = true; });
    await Promise.resolve();

    expect(harness.browser.activeTabId).toBe(harness.tab.id);
    expect(activationSettled).toBe(false);
    expect(harness.lifecycle.browserTabLifecycle(harness.tab).cleanupOperation).toBeNull();

    harness.rejectNavigation();
    await expect(navigation).resolves.toBe(false);
    await expect(Promise.all(activations)).resolves.toEqual([true, true]);

    expect(harness.tab).toMatchObject({
      created: true,
      loading: false,
      url: 'https://old.example',
      title: 'Old title',
      history: ['https://old.example'],
      historyIndex: 0,
    });
    expect(harness.restorationCount()).toBe(1);
  });

  it('settles selected-tab activation without restoration after pending navigation succeeds', async () => {
    const harness = pendingSelectedTabLifecycleHarness();
    const navigation = harness.navigateBrowser('https://new.example', { tabId: harness.tab.id });
    await Promise.resolve();
    harness.browser.activeTabId = harness.successor.id;

    const activation = harness.activateBrowserTab(harness.project, harness.tab.id);
    let activationSettled = false;
    activation.then(() => { activationSettled = true; });
    await Promise.resolve();

    expect(activationSettled).toBe(false);
    harness.resolveNavigation();

    await expect(navigation).resolves.toBe(true);
    await expect(activation).resolves.toBe(true);
    expect(harness.tab).toMatchObject({ created: true, url: 'https://new.example' });
    expect(harness.restorationCount()).toBe(0);
  });

  it('does not restore a selected tab switched away from before pending navigation settles', async () => {
    const harness = pendingSelectedTabLifecycleHarness();
    const navigation = harness.navigateBrowser('https://new.example', { tabId: harness.tab.id });
    await Promise.resolve();
    harness.browser.activeTabId = harness.successor.id;

    const activation = harness.activateBrowserTab(harness.project, harness.tab.id);
    let activationSettled = false;
    activation.then(() => { activationSettled = true; });
    await Promise.resolve();
    expect(activationSettled).toBe(false);
    harness.browser.activeTabId = harness.successor.id;
    harness.rejectNavigation();

    await expect(navigation).resolves.toBe(false);
    await expect(activation).resolves.toBe(true);
    expect(harness.browser.activeTabId).toBe(harness.successor.id);
    expect(harness.tab.created).toBe(false);
    expect(harness.restorationCount()).toBe(0);
  });

  it('does not restore a selected tab closed while failed navigation cleanup settles', async () => {
    const harness = pendingSelectedTabLifecycleHarness();
    harness.deferCleanup();
    const navigation = harness.navigateBrowser('https://new.example', { tabId: harness.tab.id });
    await Promise.resolve();
    harness.browser.activeTabId = harness.successor.id;

    const activation = harness.activateBrowserTab(harness.project, harness.tab.id);
    harness.rejectNavigation();
    await harness.cleanupStarted;

    const closing = harness.closeBrowserTab(harness.project, harness.tab.id);
    await expect(closing).resolves.toBe(true);
    harness.resolveCleanup();

    await expect(navigation).resolves.toBe(false);
    await expect(activation).resolves.toBe(false);
    expect(harness.browser.tabs).not.toContain(harness.tab);
    expect(harness.browser.activeTabId).toBe(harness.successor.id);
    expect(harness.restorationCount()).toBe(0);
  });

  it('activates the terminal redirect URL returned by the exact native navigation', async () => {
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a', url: 'https://old.example', created: false, loading: false, title: 'Old',
      history: ['https://old.example'], historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const dependencies = browserNavigationDependencies(project, browser, tab, async () => undefined);
    dependencies.invoke = (async (command: string) => command === 'browser_navigate'
      ? {
        terminalUrl: 'https://terminal.example/account',
      }
      : undefined) as any;
    const navigateBrowser = compileFunction<(url: string, options: Record<string, unknown>) => Promise<boolean>>(
      functionSource(mainJs, 'navigateBrowser'), dependencies,
    );

    await expect(navigateBrowser('https://requested.example', { tabId: tab.id })).resolves.toBe(true);
    expect(tab).toMatchObject({ created: true, url: 'https://terminal.example/account' });
    expect(tab.history).toEqual(['https://old.example', 'https://terminal.example/account']);
    expect(dependencies.browserTabLifecycle(tab).liveUrl).toBe('https://terminal.example/account');
  });

  it('restores saved tab metadata while marking a timed-out native view dead', async () => {
    const calls: string[] = [];
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a', url: 'https://old.example/current', created: true, loading: false,
      title: 'Saved title',
      history: ['https://old.example', 'https://old.example/current'], historyIndex: 1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      nativeLabel: 'project-a:tab-a', liveGeneration: 1, liveUrl: tab.url,
      liveNavigationToken: 'old', viewLive: true,
    });
    const dependencies = browserNavigationDependencies(project, browser, tab, async (command) => {
      calls.push(command);
      if (command === 'browser_navigate') throw new Error('browser navigation timed out');
    }, lifecycle);
    Object.assign(dependencies, {
      invalidateBrowserAutomation: async () => { calls.push('invalidate'); return true; },
      removeBrowserControlResource: async () => { calls.push('remove'); return true; },
    });
    const navigateBrowser = compileFunction<(url: string, options: Record<string, unknown>) => Promise<boolean>>(
      functionSource(mainJs, 'navigateBrowser'), dependencies,
    );

    await expect(navigateBrowser('https://requested.example', { tabId: tab.id })).resolves.toBe(false);
    expect(tab).toMatchObject({
      title: 'Saved title',
      url: 'https://old.example/current',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
      created: false,
      loading: false,
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      nativeLabel: null, liveGeneration: 0, liveUrl: null, viewLive: false,
    });
    expect(calls).toContain('remove');
  });

  it('restores the saved tab snapshot when native completion races a timeout', async () => {
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example/current',
      created: true,
      loading: false,
      title: 'Saved title',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    project.browsersByWorktree['/workspace'] = browser;
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      nativeLabel: 'project-a:tab-a',
      liveGeneration: 1,
      liveUrl: tab.url,
      liveNavigationToken: 'old',
      viewLive: true,
    });
    let handlers: ReturnType<typeof browserNativeEventHandlers>;
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async (command, args) => {
        if (command !== 'browser_navigate') return;
        expect(handlers.handleBrowserPageLoad({
          payload: {
            label: String(args.label),
            url: String(args.url),
            phase: 'finished',
            navigationToken: String(args.navigationToken),
          },
        })).toBe(true);
        throw new Error('browser navigation timed out');
      },
      lifecycle,
    );
    handlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane: dependencies.findBrowserPane(),
      nativeLabel: 'project-a:tab-a',
    });
    Object.assign(dependencies, {
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => true,
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    await expect(
      navigateBrowser('https://requested.example', { tabId: tab.id }),
    ).resolves.toBe(false);
    expect(tab).toMatchObject({
      title: 'Saved title',
      url: 'https://old.example/current',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
      created: false,
      loading: false,
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      nativeLabel: null,
      pendingGeneration: 0,
      pendingUrl: null,
      liveGeneration: 0,
      liveUrl: null,
      eventUrl: null,
      viewLive: false,
    });
  });

  it('retires a completed native view after a generic invoke rejection and recreates it safely', async () => {
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example/current',
      created: true,
      loading: false,
      title: 'Saved title',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    project.browsersByWorktree['/workspace'] = browser;
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      nativeLabel: 'project-a:tab-a',
      liveGeneration: 1,
      controlGeneration: 1,
      liveUrl: tab.url,
      liveNavigationToken: 'old-token',
      eventUrl: tab.url,
      viewLive: true,
    });
    const nativeCalls: Array<[string, Record<string, unknown>]> = [];
    const statuses: Array<[string, string]> = [];
    let handlers: ReturnType<typeof browserNativeEventHandlers>;
    let navigationAttempts = 0;
    const invoke = async (command: string, args: Record<string, unknown>) => {
      nativeCalls.push([command, args]);
      if (command !== 'browser_navigate') return;
      navigationAttempts += 1;
      if (navigationAttempts !== 1) return;
      expect(handlers.handleBrowserPageLoad({
        payload: {
          label: String(args.label),
          url: String(args.url),
          phase: 'finished',
          navigationToken: String(args.navigationToken),
        },
      })).toBe(true);
      throw new Error('native rejected after completion');
    };
    const dependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      invoke,
      lifecycle,
    );
    handlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane: dependencies.findBrowserPane(),
      nativeLabel: 'project-a:tab-a',
    });
    Object.assign(dependencies, {
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => true,
      setStatus: (message: string, level: string) => statuses.push([message, level]),
      discardObsoleteBrowserNavigation: compileFunction<
        (context: Record<string, unknown>) => Promise<boolean>
      >(functionSource(mainJs, 'discardObsoleteBrowserNavigation'), {
        ...lifecycle,
        invalidateBrowserAutomation: async () => true,
        removeBrowserControlResource: async () => true,
        invoke,
        syncProjectBrowser: () => {},
        saveWorkspaceSoon: () => {},
        setStatus: (message: string, level: string) => statuses.push([message, level]),
        boundedBrowserError: dependencies.boundedBrowserError,
      }),
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), dependencies);

    await expect(
      navigateBrowser('https://attempted.example', { tabId: tab.id }),
    ).resolves.toBe(false);

    expect(tab).toEqual({
      id: 'tab-a',
      url: 'https://old.example/current',
      created: false,
      loading: false,
      title: 'Saved title',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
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
        label: 'project-a:tab-a',
        url: 'https://attempted.example/late',
        phase: 'finished',
      },
    })).toBe(false);
    expect(handlers.handleBrowserTitle({
      payload: {
        label: 'project-a:tab-a',
        url: 'https://attempted.example/late',
        title: 'Late native title',
      },
    })).toBe(false);
    expect(tab).toMatchObject({
      url: 'https://old.example/current',
      title: 'Saved title',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
    });
    expect(nativeCalls.map(([command]) => command)).toEqual([
      'browser_navigate',
      'browser_destroy',
    ]);
    expect(statuses).toEqual([
      ['browser navigation failed: native rejected after completion', 'error'],
    ]);

    const restoreDormantBrowserTab = compileFunction<
      (value: typeof project, valueTab: BrowserNavigationTab) => Promise<boolean>
    >(functionSource(mainJs, 'restoreDormantBrowserTab'), {
      ...lifecycle,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: dependencies.findBrowserPane,
      navigateBrowser,
    });
    const activateBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'activateBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: dependencies.findBrowserPane,
      ensureBrowserModel: () => browser,
      markActiveSurface: () => {},
      renderBrowserTabs: () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
      restoreDormantBrowserTab,
    });

    await expect(activateBrowserTab(project, tab.id)).resolves.toBe(true);
    expect(nativeCalls.filter(([command]) => command === 'browser_navigate').map(([, args]) => args.url))
      .toEqual(['https://attempted.example', 'https://old.example/current']);
    expect(tab).toEqual({
      id: 'tab-a',
      url: 'https://old.example/current',
      created: true,
      loading: false,
      title: 'Saved title',
      history: ['https://old.example', 'https://old.example/current'],
      historyIndex: 1,
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      nativeLabel: 'project-a:tab-a',
      liveUrl: 'https://old.example/current',
      viewLive: true,
    });
  });
});
