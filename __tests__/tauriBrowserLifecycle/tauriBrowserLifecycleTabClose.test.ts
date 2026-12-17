import { describe, it, expect } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  type BrowserNavigationTab,
  type IdentifiedBrowserProjectFixture,
  type BrowserPaneThreadFixture,
  browserLifecycleHarness,
  browserNavigationDependencies,
  browserNativeEventHandlers,
} from './harness.js';

describe('Tauri native browser lifecycle', () => {
  it('destroys a browser view before removing its tab state', async () => {
    const calls: string[] = [];
    const project: IdentifiedBrowserProjectFixture = {
      id: 'project-a',
      browsersByWorktree: {
        '/workspace': {
          activeTabId: 'tab-a',
          tabs: [
            { id: 'tab-a', created: true },
            { id: 'tab-b', created: true },
          ],
        },
      },
    };
    const closeBrowserTab = compileFunction<
      (project: IdentifiedBrowserProjectFixture, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...browserLifecycleHarness(),
      activeProject: () => project,
      ensureBrowserModel: (value: typeof project) => value.browsersByWorktree['/workspace'],
      invoke: async (command: string, args: { label: string }) => {
        calls.push(`${command}:${args.label}:${project.browsersByWorktree['/workspace'].tabs.length}`);
      },
      browserLabelForTab: (value: typeof project, tab: { id: string }) => `${value.id}:${tab.id}`,
      setStatus: () => {},
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
    });

    await expect(closeBrowserTab(project, 'tab-a')).resolves.toBe(true);
    expect(calls).toEqual([
      'browser_destroy:project-a:tab-a:2',
      'render',
      'sync',
      'save',
    ]);
    expect(project.browsersByWorktree['/workspace']).toMatchObject({
      activeTabId: 'tab-b',
      tabs: [{ id: 'tab-b' }],
    });
  });

  it('aborts tab destruction when semantic invalidation fails', async () => {
    const nativeCalls: string[] = [];
    const statuses: string[] = [];
    const project = {
      id: 'project-a', root: '/project',
      browsersByWorktree: { '/workspace': { activeTabId: 'tab-a', tabs: [{ id: 'tab-a', created: true }] } },
    };
    const lifecycle = browserLifecycleHarness();
    lifecycle.browserTabLifecycle(project.browsersByWorktree['/workspace'].tabs[0]).nativeLabel = 'native';
    const closeBrowserTab = compileFunction<(value: typeof project, tabId: string) => Promise<boolean>>(
      functionSource(mainJs, 'closeBrowserTab'), {
        ...lifecycle,
        activeProject: () => project,
        ensureBrowserModel: () => project.browsersByWorktree['/workspace'],
        invalidateBrowserAutomation: async () => false,
        invoke: async (command: string) => { nativeCalls.push(command); },
        browserLabelForTab: () => 'project-a:tab-a',
        setStatus: (message: string) => statuses.push(message),
        renderBrowserTabs: () => {}, syncProjectBrowser: () => {}, saveWorkspaceSoon: () => {},
      },
    );

    await expect(closeBrowserTab(project, 'tab-a')).resolves.toBe(false);
    expect(nativeCalls).toEqual([]);
    expect(statuses).toEqual(['browser automation invalidation failed']);
    expect(project.browsersByWorktree['/workspace'].tabs).toHaveLength(1);
  });

  it('aborts tab destruction when canonical resource removal is unconfirmed', async () => {
    const nativeCalls: string[] = [];
    const statuses: string[] = [];
    const project = {
      id: 'project-a', root: '/project',
      browsersByWorktree: { '/workspace': { activeTabId: 'tab-a', tabs: [{ id: 'tab-a', created: true }] } },
    };
    const lifecycle = browserLifecycleHarness();
    lifecycle.browserTabLifecycle(
      project.browsersByWorktree['/workspace'].tabs[0],
    ).nativeLabel = 'native';
    const closeBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      ensureBrowserModel: () => project.browsersByWorktree['/workspace'],
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => false,
      invoke: async (command: string) => {
        nativeCalls.push(command);
      },
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: (message: string) => statuses.push(message),
      renderBrowserTabs: () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
    });

    await expect(closeBrowserTab(project, 'tab-a')).resolves.toBe(false);
    expect(nativeCalls).toEqual([]);
    expect(statuses).toEqual([
      'browser tab close failed before native teardown: browser control resource removal was not confirmed',
    ]);
    expect(project.browsersByWorktree['/workspace'].tabs).toHaveLength(1);
  });

  it('retains the live focus identity after native browser destruction fails', async () => {
    const statuses: Array<[string, string]> = [];
    const restoredTabs: string[] = [];
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://current.example',
      created: true,
      loading: false,
      title: 'Current title',
      history: ['https://current.example'],
      historyIndex: 0,
    };
    const browser = {
      activeTabId: tab.id,
      tabs: [tab],
    };
    const project = {
      id: 'project-a',
      root: '/project',
      browsersByWorktree: {
        '/workspace': browser,
      },
    };
    const pane: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: project.id,
      worktreePath: '/workspace',
    };
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      generation: 7,
      invalidationGeneration: 2,
      nativeLabel: 'native-tab-a',
      liveGeneration: 7,
      controlGeneration: 11,
      liveUrl: tab.url,
      liveNavigationToken: 'current-token',
      eventUrl: tab.url,
      viewLive: true,
    });
    const closeBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      ensureBrowserModel: () => browser,
      invoke: async () => { throw new Error('native unavailable'); },
      installBrowserAutomationForPair: async (pair: { tab: { id: string } }) => {
        restoredTabs.push(pair.tab.id);
        return true;
      },
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: (text: string, level: string) => statuses.push([text, level]),
      renderBrowserTabs: () => { throw new Error('must not render'); },
      syncProjectBrowser: () => { throw new Error('must not sync'); },
      saveWorkspaceSoon: () => { throw new Error('must not save'); },
    });

    await expect(closeBrowserTab(project, 'tab-a')).resolves.toBe(false);
    expect(browser).toMatchObject({
      activeTabId: 'tab-a',
      tabs: [{ id: 'tab-a', created: true }],
    });
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      closing: false,
      generation: 7,
      invalidationGeneration: 2,
      nativeLabel: 'native-tab-a',
      liveGeneration: 7,
      controlGeneration: 11,
      liveUrl: 'https://current.example',
      liveNavigationToken: 'current-token',
      eventUrl: 'https://current.example',
      viewLive: true,
    });
    expect(statuses).toEqual([[
      'browser tab close failed: native unavailable',
      'error',
    ]]);
    expect(restoredTabs).toEqual(['tab-a']);

    const focusHandlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab,
      pane,
      nativeLabel: 'native-tab-a',
    });
    expect(focusHandlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 7,
        navigationToken: 'current-token',
      },
    })).toBe(true);
  });

  it('does not revive a live identity superseded while a tab close is pending', async () => {
    let rejectDestroy!: (error: Error) => void;
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      url: 'https://old.example',
      created: true,
      loading: false,
      title: 'Old title',
      history: ['https://old.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const project = {
      id: 'project-a',
      root: '/project',
      browsersByWorktree: { '/workspace': browser },
    };
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      generation: 7,
      invalidationGeneration: 2,
      nativeLabel: 'native-tab-a',
      liveGeneration: 7,
      liveUrl: tab.url,
      liveNavigationToken: 'old-token',
      eventUrl: tab.url,
      viewLive: true,
    });
    const closeBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      ensureBrowserModel: () => browser,
      invoke: () => new Promise<void>((_resolve, reject) => { rejectDestroy = reject; }),
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: () => {},
      renderBrowserTabs: () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
    });

    const closing = closeBrowserTab(project, tab.id);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      generation: 9,
      invalidationGeneration: 4,
      nativeLabel: 'native-tab-a-replacement',
      liveGeneration: 9,
      liveUrl: 'https://replacement.example',
      liveNavigationToken: 'replacement-token',
      eventUrl: 'https://replacement.example',
      viewLive: true,
    });
    rejectDestroy(new Error('native unavailable'));

    await expect(closing).resolves.toBe(false);
    expect(lifecycle.browserTabLifecycle(tab)).toMatchObject({
      closing: false,
      generation: 9,
      invalidationGeneration: 4,
      nativeLabel: 'native-tab-a-replacement',
      liveGeneration: 9,
      liveUrl: 'https://replacement.example',
      liveNavigationToken: 'replacement-token',
      eventUrl: 'https://replacement.example',
      viewLive: true,
    });
  });

  it('does not remove a successor when duplicate tab closes resolve concurrently', async () => {
    const destroyResolvers: Array<() => void> = [];
    const calls: string[] = [];
    const project: IdentifiedBrowserProjectFixture = {
      id: 'project-a',
      browsersByWorktree: {
        '/workspace': {
          activeTabId: 'tab-a',
          tabs: [
            { id: 'tab-a', created: true },
            { id: 'tab-b', created: true },
            { id: 'tab-c', created: true },
          ],
        },
      },
    };
    const closeBrowserTab = compileFunction<
      (project: IdentifiedBrowserProjectFixture, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...browserLifecycleHarness(),
      activeProject: () => project,
      ensureBrowserModel: (value: typeof project) => value.browsersByWorktree['/workspace'],
      invoke: (command: string, args: { label: string }) => {
        calls.push(`${command}:${args.label}`);
        return new Promise<void>((resolve) => destroyResolvers.push(resolve));
      },
      browserLabelForTab: (value: typeof project, tab: { id: string }) => `${value.id}:${tab.id}`,
      setStatus: () => {},
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
    });

    const firstClose = closeBrowserTab(project, 'tab-b');
    const duplicateClose = closeBrowserTab(project, 'tab-b');
    await Promise.resolve();
    await expect(duplicateClose).resolves.toBe(false);
    expect(destroyResolvers).toHaveLength(1);

    destroyResolvers[0]();
    await expect(firstClose).resolves.toBe(true);

    expect(project.browsersByWorktree['/workspace']).toEqual({
      activeTabId: 'tab-a',
      tabs: [
        { id: 'tab-a', created: true },
        { id: 'tab-c', created: true },
      ],
    });
    expect(calls).toEqual([
      'browser_destroy:project-a:tab-b',
      'render',
      'sync',
      'save',
    ]);
  });

  it('blocks activation and navigation while a tab close is pending', async () => {
    let resolveDestroy!: () => void;
    const lifecycle = browserLifecycleHarness();
    const calls: string[] = [];
    const project = {
      id: 'project-a',
      browsersByWorktree: {
        '/workspace': {
          activeTabId: 'tab-b',
          tabs: [
            {
              id: 'tab-a',
              created: true,
              loading: false,
              url: 'https://old.example',
              title: 'Old',
              history: ['https://old.example'],
              historyIndex: 0,
            },
            {
              id: 'tab-b',
              created: true,
              loading: false,
              url: 'https://active.example',
              title: 'Active',
              history: ['https://active.example'],
              historyIndex: 0,
            },
          ],
        },
      },
    };
    const browser = project.browsersByWorktree['/workspace'];
    const tab = browser.tabs[0];
    const closeBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      ensureBrowserModel: () => browser,
      invoke: (command: string) => {
        calls.push(command);
        return new Promise<void>((resolve) => { resolveDestroy = resolve; });
      },
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: () => {},
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
    });
    const activateBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'activateBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      ensureBrowserModel: () => browser,
      findBrowserPane: () => null,
      markActiveSurface: () => calls.push('surface'),
      renderBrowserTabs: () => calls.push('activate-render'),
      syncProjectBrowser: () => calls.push('activate-sync'),
      saveWorkspaceSoon: () => calls.push('activate-save'),
      restoreDormantBrowserTab: async () => true,
    });
    const navigationDependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      async (command) => { calls.push(`navigate:${command}`); },
    );
    Object.assign(navigationDependencies, lifecycle, {
      createBrowserPane: async () => {
        calls.push('create-pane');
        return null;
      },
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), navigationDependencies);

    const closing = closeBrowserTab(project, tab.id);
    await Promise.resolve();

    await expect(activateBrowserTab(project, tab.id)).resolves.toBe(false);
    await expect(navigateBrowser('https://new.example', { tabId: tab.id })).resolves.toBe(false);
    await expect(closeBrowserTab(project, tab.id)).resolves.toBe(false);
    expect(browser.activeTabId).toBe('tab-b');
    expect(browser.tabs).toContain(tab);
    expect(calls).toEqual(['browser_destroy']);

    resolveDestroy();
    await expect(closing).resolves.toBe(true);
    expect(browser.tabs).not.toContain(tab);
    expect(calls).toEqual(['browser_destroy', 'render', 'sync', 'save']);
  });

  it('destroys a native view created by navigation that became obsolete during tab close', async () => {
    let resolveNavigation!: () => void;
    let resolveClose!: () => void;
    let destroyCalls = 0;
    const lifecycle = browserLifecycleHarness();
    const calls: string[] = [];
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      created: true,
      loading: false,
      url: 'https://old.example',
      title: 'Saved title',
      history: ['https://old.example'],
      historyIndex: 0,
    };
    const successor: BrowserNavigationTab = {
      id: 'tab-b',
      created: true,
      loading: false,
      url: 'https://successor.example',
      title: 'Successor',
      history: ['https://successor.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab, successor] };
    const pane = {
      id: 'web-pane',
      kind: 'web',
      projectId: project.id,
      worktreePath: '/workspace',
      closing: false,
      closeStarted: false,
    };
    const invoke = (command: string): Promise<void> => {
      calls.push(command);
      if (command === 'browser_navigate') {
        return new Promise<void>((resolve) => { resolveNavigation = resolve; });
      }
      if (command === 'browser_destroy') {
        destroyCalls += 1;
        if (destroyCalls === 1) {
          return new Promise<void>((resolve) => { resolveClose = resolve; });
        }
      }
      return Promise.resolve();
    };
    const navigationDependencies = browserNavigationDependencies(project, browser, tab, invoke);
    Object.assign(navigationDependencies, lifecycle, {
      createBrowserPane: async () => pane,
      findBrowserPane: () => pane,
      findThread: () => pane,
      browserNavigationIsCurrent: (context: {
        tab: BrowserNavigationTab;
        browser: typeof browser;
        generation: number;
      }) => (
        !lifecycle.browserTabIsClosing(context.tab) &&
        lifecycle.browserTabLifecycle(context.tab).generation === context.generation &&
        context.browser.tabs.includes(context.tab)
      ),
      discardObsoleteBrowserNavigation: async (context: {
        tab: BrowserNavigationTab;
        browser: typeof browser;
        label: string;
        previousTitle: string;
      }) => {
        lifecycle.invalidateBrowserNavigation(context.tab);
        await invoke('browser_destroy');
        if (context.browser.tabs.includes(context.tab)) {
          context.tab.created = false;
          context.tab.loading = false;
          context.tab.title = context.previousTitle;
        }
        return true;
      },
    });
    const navigateBrowser = compileFunction<
      (url: string, options: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'navigateBrowser'), navigationDependencies);
    const closeBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      ensureBrowserModel: () => browser,
      invoke,
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: () => {},
      renderBrowserTabs: () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
    });

    const navigation = navigateBrowser('https://new.example', { tabId: tab.id });
    await Promise.resolve();
    const queuedNavigation = navigateBrowser('https://queued.example', { tabId: tab.id });
    await Promise.resolve();
    expect(calls).toEqual(['browser_navigate']);
    const closing = closeBrowserTab(project, tab.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['browser_navigate', 'browser_destroy']);

    resolveClose();
    await expect(closing).resolves.toBe(true);
    expect(browser.tabs).toEqual([successor]);
    expect(browser.activeTabId).toBe(successor.id);

    resolveNavigation();
    await expect(navigation).resolves.toBe(false);
    await expect(queuedNavigation).resolves.toBe(false);
    expect(calls).toEqual(['browser_navigate', 'browser_destroy', 'browser_destroy']);
    expect(tab).toMatchObject({
      url: 'https://old.example',
      history: ['https://old.example'],
      historyIndex: 0,
    });
  });

  it('awaits restoration when active close promotes a dormant saved tab', async () => {
    let resolveRestoration!: () => void;
    const calls: string[] = [];
    const dormantTab = {
      id: 'tab-b',
      created: false,
      url: 'https://example.org',
      title: 'Example',
      history: ['https://example.com', 'https://example.org'],
      historyIndex: 1,
    };
    const project = {
      id: 'project-a',
      browsersByWorktree: {
        '/workspace': {
          activeTabId: 'tab-a',
          tabs: [
            { id: 'tab-a', created: true, url: 'https://old.example' },
            dormantTab,
          ],
        },
      },
    };
    const closeBrowserTab = compileFunction<
      (value: typeof project, tabId: string) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserTab'), {
      ...browserLifecycleHarness(),
      activeProject: () => project,
      ensureBrowserModel: (value: typeof project) => value.browsersByWorktree['/workspace'],
      invoke: async (command: string) => {
        calls.push(command);
        if (command === 'browser_current_url') {
          return 'https://new.example/account';
        }
      },
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: () => {},
      renderBrowserTabs: () => calls.push('render'),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
      restoreDormantBrowserTab: async (_: typeof project, tab: typeof dormantTab) => {
        calls.push(`restore:${tab.id}`);
        await new Promise<void>((resolve) => {
          resolveRestoration = () => {
            tab.created = true;
            resolve();
          };
        });
        return true;
      },
    });

    const closing = closeBrowserTab(project, 'tab-a');
    let settled = false;
    closing.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(project.browsersByWorktree['/workspace']).toMatchObject({
      activeTabId: 'tab-b',
      tabs: [{ id: 'tab-b', created: false }],
    });
    expect(dormantTab.history).toEqual(['https://example.com', 'https://example.org']);
    expect(dormantTab.historyIndex).toBe(1);
    expect(calls).toEqual(['browser_destroy', 'render', 'sync', 'save', 'restore:tab-b']);

    resolveRestoration();
    await expect(closing).resolves.toBe(true);
    expect(dormantTab.created).toBe(true);
    expect(dormantTab.history).toEqual(['https://example.com', 'https://example.org']);
    expect(dormantTab.historyIndex).toBe(1);
  });
});
