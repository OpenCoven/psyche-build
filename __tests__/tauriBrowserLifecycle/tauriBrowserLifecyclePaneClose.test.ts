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
  it('invalidates in-flight navigation and blocks navigation or new tabs during pane teardown', async () => {
    let resolveNavigation!: () => void;
    let resolveTeardown!: (outcome: {
      destroyed: string[];
      failures: Array<{ label: string; error: string }>;
    }) => void;
    const lifecycle = browserLifecycleHarness();
    let panePresent = true;
    const calls: string[] = [];
    const thread = {
      id: 'web-pane',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/workspace',
      closing: false,
      closeStarted: false,
    };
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
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const invoke = (
      command: string,
      args: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push(command);
      if (command === 'browser_navigate') {
        return new Promise<void>((resolve) => { resolveNavigation = resolve; });
      }
      if (command === 'browser_destroy_many') {
        return new Promise((resolve) => { resolveTeardown = resolve; });
      }
      if (command === 'browser_destroy') {
        expect(args).toEqual({ label: 'project-a:tab-a' });
        return Promise.resolve();
      }
      return Promise.resolve();
    };
    const navigationDependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      invoke as (command: string, args: Record<string, unknown>) => Promise<void>,
    );
    Object.assign(navigationDependencies, lifecycle, {
      activeWorkspaceRoot: () => '/workspace',
      createBrowserPane: async () => {
        if (!panePresent) throw new Error('queued navigation recreated the removed pane');
        return thread;
      },
      findBrowserPane: () => panePresent ? thread : null,
      findThread: () => panePresent ? thread : null,
      browserNavigationIsCurrent: (context: {
        tab: BrowserNavigationTab;
        pane: typeof thread;
        browser: typeof browser;
        generation: number;
      }) => (
        !lifecycle.browserTabIsClosing(context.tab) &&
        !lifecycle.browserPaneIsClosing(context.pane) &&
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
        await invoke('browser_destroy', { label: context.label });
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
    const closeBrowserPane = compileFunction<
      (value: typeof thread) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => browser,
      invoke,
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: () => {},
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => {
        calls.push('close');
        panePresent = false;
        thread.closeStarted = true;
        thread.closing = true;
        return true;
      },
      state: { activeThreadId: 'web-pane' },
      markActiveSurface: () => calls.push('surface'),
    });
    const openBlankBrowserTab = compileFunction<
      (options?: { requireNew?: boolean }) => Promise<BrowserNavigationTab | null>
    >(functionSource(mainJs, 'openBlankBrowserTab'), {
      ...lifecycle,
      activeProject: () => project,
      activeWorkspaceRoot: () => '/workspace',
      findBrowserPane: () => thread,
      createBrowserPane: async () => { throw new Error('must not create pane'); },
      markActiveSurface: () => { throw new Error('must not activate'); },
      ensureBrowserModel: () => browser,
      createBrowserTab: () => { throw new Error('must not create tab'); },
      renderBrowserTabs: () => {},
      syncProjectBrowser: () => {},
      restoreDormantBrowserTab: async () => false,
      currentBrowserTab: () => tab,
      urlInput: null,
    });

    const navigation = navigateBrowser('https://new.example', { tabId: tab.id });
    await Promise.resolve();
    const queuedNavigation = navigateBrowser('https://queued.example', { tabId: tab.id });
    await Promise.resolve();
    expect(calls).toEqual(['browser_navigate']);
    const closing = closeBrowserPane(thread);
    await Promise.resolve();

    await expect(navigateBrowser('https://blocked.example', { tabId: tab.id })).resolves.toBe(false);
    await expect(openBlankBrowserTab({ requireNew: true })).resolves.toBeNull();
    await expect(closeBrowserPane(thread)).resolves.toBe(false);
    expect(calls).toEqual(['browser_navigate']);

    resolveNavigation();
    await expect(navigation).resolves.toBe(false);
    await expect(queuedNavigation).resolves.toBe(false);
    await Promise.resolve();
    expect(calls).toEqual([
      'browser_navigate',
      'browser_destroy',
      'browser_destroy_many',
    ]);

    resolveTeardown({
      destroyed: ['project-a:tab-a'],
      failures: [],
    });
    await expect(closing).resolves.toBe(true);
    expect(tab).toMatchObject({
      created: false,
      loading: false,
      url: 'https://old.example',
      history: ['https://old.example'],
      historyIndex: 0,
    });

    expect(tab).toMatchObject({
      created: false,
      loading: false,
      title: 'Saved title',
      url: 'https://old.example',
      history: ['https://old.example'],
      historyIndex: 0,
    });
    expect(calls).toEqual([
      'browser_navigate',
      'browser_destroy',
      'browser_destroy_many',
      'save',
      'stage',
      'close',
      'surface',
    ]);
  });

  it('drains stale navigation cleanup before partial pane recovery recreates its native label', async () => {
    let resolveNavigation!: () => void;
    const lifecycle = browserLifecycleHarness();
    const calls: string[] = [];
    const statuses: Array<[string, string]> = [];
    const thread = {
      id: 'web-pane',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/workspace',
      closing: false,
      closeStarted: false,
    };
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      created: true,
      loading: false,
      url: 'https://saved.example',
      title: 'Saved title',
      history: ['https://saved.example'],
      historyIndex: 0,
    };
    const failedTab: BrowserNavigationTab = {
      id: 'tab-b',
      created: true,
      loading: false,
      url: 'https://failed.example',
      title: 'Failed tab',
      history: ['https://failed.example'],
      historyIndex: 0,
    };
    const browser = { activeTabId: tab.id, tabs: [tab, failedTab] };
    const nativeViews = new Set(['project-a:tab-a', 'project-a:tab-b']);
    const invoke = (
      command: string,
      args: { labels?: string[]; label?: string; url?: string },
    ): Promise<unknown> => {
      if (command === 'browser_navigate' && args.url === 'https://new.example') {
        calls.push(`navigate:${args.label}`);
        return new Promise<void>((resolve) => { resolveNavigation = resolve; });
      }
      if (command === 'browser_destroy') {
        calls.push(`destroy:${args.label}`);
        nativeViews.delete(String(args.label));
        return Promise.resolve();
      }
      if (command === 'browser_destroy_many') {
        calls.push(`destroy-many:${args.labels?.join(',')}`);
        nativeViews.delete('project-a:tab-a');
        return Promise.resolve({
          destroyed: ['project-a:tab-a'],
          failures: [{
            label: 'project-a:tab-b',
            error: 'tab-b destroy failed',
          }],
        });
      }
      if (command === 'browser_navigate') {
        calls.push(`recover:${args.label}`);
        nativeViews.add(String(args.label));
        return Promise.resolve({});
      }
      throw new Error(`unexpected command ${command}`);
    };
    const navigationDependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      invoke as (command: string, args: Record<string, unknown>) => Promise<void>,
    );
    Object.assign(navigationDependencies, lifecycle, {
      activeWorkspaceRoot: () => '/workspace',
      createBrowserPane: async () => thread,
      findBrowserPane: () => thread,
      findThread: () => thread,
      discardObsoleteBrowserNavigation: async (context: {
        tab: BrowserNavigationTab;
        browser: typeof browser;
        label: string;
        previousTitle: string;
      }) => {
        lifecycle.invalidateBrowserNavigation(context.tab);
        await invoke('browser_destroy', { label: context.label });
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
    const closeBrowserPane = compileFunction<
      (value: typeof thread) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => browser,
      invoke,
      browserLabelForTab: (_: typeof project, value: BrowserNavigationTab) =>
        `${project.id}:${value.id}`,
      nativeBrowserLabel: (label: string) => label,
      setStatus: (text: string, level: string) => statuses.push([text, level]),
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => { calls.push('close'); return true; },
      syncProjectBrowser: () => calls.push('sync'),
      state: { activeThreadId: 'web-pane' },
      markActiveSurface: () => calls.push('surface'),
    });

    const navigation = navigateBrowser('https://new.example', { tabId: tab.id });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['navigate:project-a:tab-a']);

    const closing = closeBrowserPane(thread);
    let closeSettled = false;
    closing.then(() => { closeSettled = true; });
    await Promise.resolve();
    await Promise.resolve();

    expect(closeSettled).toBe(false);
    expect(calls).toEqual(['navigate:project-a:tab-a']);
    await expect(navigateBrowser('https://blocked.example', { tabId: tab.id })).resolves.toBe(false);

    resolveNavigation();
    await expect(navigation).resolves.toBe(false);
    await expect(closing).resolves.toBe(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(tab).toMatchObject({
      created: true,
      loading: false,
      url: 'https://saved.example',
      history: ['https://saved.example'],
      historyIndex: 0,
    });
    expect(failedTab.created).toBe(true);
    expect(nativeViews).toEqual(new Set(['project-a:tab-a', 'project-a:tab-b']));
    expect(calls).toEqual([
      'navigate:project-a:tab-a',
      'destroy:project-a:tab-a',
      'destroy-many:project-a:tab-a,project-a:tab-b',
      'recover:project-a:tab-a',
      'sync',
      'save',
    ]);
    expect(statuses).toEqual([[
      'browser pane close failed; native close failures: project-a:tab-b: tab-b destroy failed; recreated 1/1 confirmed-destroyed live tabs',
      'error',
    ]]);
  });

  it('recovers a retained live pane after stale cleanup and destroy-many transport rejection', async () => {
    let resolveNavigation!: () => void;
    const lifecycle = browserLifecycleHarness();
    const calls: string[] = [];
    const statuses: Array<[string, string]> = [];
    const thread: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/workspace',
    };
    const project = { id: 'project-a' };
    const tab: BrowserNavigationTab = {
      id: 'tab-a',
      created: true,
      loading: false,
      url: 'https://saved.example/current',
      title: 'Saved current title',
      history: ['https://saved.example', 'https://saved.example/current'],
      historyIndex: 1,
    };
    const browser = { activeTabId: tab.id, tabs: [tab] };
    const nativeViews = new Set(['project-a:tab-a']);
    const invoke = (
      command: string,
      args: { labels?: string[]; label?: string; url?: string },
    ): Promise<unknown> => {
      if (command === 'browser_navigate' && args.url === 'https://new.example') {
        calls.push(`navigate:${args.url}`);
        return new Promise<void>((resolve) => { resolveNavigation = resolve; });
      }
      if (command === 'browser_destroy') {
        calls.push(`destroy:${args.label}`);
        nativeViews.delete(String(args.label));
        return Promise.resolve();
      }
      if (command === 'browser_destroy_many') {
        calls.push(`destroy-many:${args.labels?.join(',')}`);
        return Promise.reject(new Error('ipc disconnected'));
      }
      if (command === 'browser_navigate') {
        calls.push(`recover:${args.label}:${args.url}`);
        nativeViews.add(String(args.label));
        return Promise.resolve({});
      }
      throw new Error(`unexpected command ${command}`);
    };
    const navigationDependencies = browserNavigationDependencies(
      project,
      browser,
      tab,
      invoke as (command: string, args: Record<string, unknown>) => Promise<void>,
      lifecycle,
    );
    Object.assign(navigationDependencies, {
      createBrowserPane: async () => thread,
      findBrowserPane: () => thread,
      findThread: () => thread,
      discardObsoleteBrowserNavigation: async (context: {
        tab: BrowserNavigationTab;
        browser: typeof browser;
        label: string;
        previousTitle: string;
      }) => {
        lifecycle.invalidateBrowserNavigation(context.tab);
        await invoke('browser_destroy', { label: context.label });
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
    const closeBrowserPane = compileFunction<
      (value: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => browser,
      invoke,
      browserLabelForTab: (_: typeof project, value: BrowserNavigationTab) =>
        `${project.id}:${value.id}`,
      nativeBrowserLabel: (label: string) => label,
      setStatus: (text: string, level: string) => statuses.push([text, level]),
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => { calls.push('close'); return true; },
      syncProjectBrowser: () => calls.push('sync'),
      state: { activeThreadId: thread.id },
      markActiveSurface: () => calls.push('surface'),
    });

    const navigation = navigateBrowser('https://new.example', { tabId: tab.id });
    await Promise.resolve();
    await Promise.resolve();
    const closing = closeBrowserPane(thread);
    await Promise.resolve();
    expect(calls).toEqual(['navigate:https://new.example']);

    resolveNavigation();
    await expect(navigation).resolves.toBe(false);
    await expect(closing).resolves.toBe(false);

    expect(browser.activeTabId).toBe(tab.id);
    expect(tab).toEqual({
      id: 'tab-a',
      created: true,
      loading: false,
      url: 'https://saved.example/current',
      title: 'Saved current title',
      history: ['https://saved.example', 'https://saved.example/current'],
      historyIndex: 1,
    });
    expect(nativeViews).toEqual(new Set(['project-a:tab-a']));
    expect(calls).toEqual([
      'navigate:https://new.example',
      'destroy:project-a:tab-a',
      'destroy-many:project-a:tab-a',
      'recover:project-a:tab-a:https://saved.example/current',
      'sync',
      'save',
    ]);
    expect(statuses).toEqual([[
      'browser pane close failed before structured teardown outcome: ipc disconnected; recreated 1/1 missing live tabs',
      'error',
    ]]);
  });

  it('destroys pane views before staging and preserves tabs as dormant', async () => {
    const calls: string[] = [];
    const thread: BrowserPaneThreadFixture = { id: 'web-pane', kind: 'web', projectId: 'project-a', worktreePath: '/workspace' };
    const project = { id: 'project-a' };
    const tabs = [
      { id: 'tab-a', created: true, loading: true },
      { id: 'tab-b', created: true, loading: false },
    ];
    const closeBrowserPane = compileFunction<
      (thread: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...browserLifecycleHarness(),
      findProject: () => project,
      ensureBrowserModel: () => ({ tabs, activeTabId: 'tab-a' }),
      invoke: async (command: string, args: { labels: string[] }) => {
        calls.push(`${command}:${args.labels.join(',')}`);
        return { destroyed: args.labels, failures: [] };
      },
      browserLabelForTab: (_: typeof project, tab: { id: string }) => `${project.id}:${tab.id}`,
      setStatus: () => {},
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => { calls.push('close'); return true; },
      state: { activeThreadId: 'web-pane' },
      markActiveSurface: (surface: string) => calls.push(`surface:${surface}`),
    });

    await expect(closeBrowserPane(thread)).resolves.toBe(true);
    expect(calls).toEqual([
      'browser_destroy_many:project-a:tab-a,project-a:tab-b',
      'save',
      'stage',
      'close',
      'surface:terminal',
    ]);
    expect(tabs).toEqual([
      { id: 'tab-a', created: false, loading: false },
      { id: 'tab-b', created: false, loading: false },
    ]);
  });

  it('does not destroy pane views when canonical resource removal is unconfirmed', async () => {
    const calls: string[] = [];
    const statuses: Array<[string, string]> = [];
    const thread: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/workspace',
    };
    const project = { id: 'project-a' };
    const tab = { id: 'tab-a', created: true, loading: false };
    const browser = { tabs: [tab], activeTabId: tab.id };
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tab), {
      nativeLabel: 'native-tab-a',
      liveGeneration: 3,
      controlGeneration: 9,
    });
    const closeBrowserPane = compileFunction<
      (value: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => browser,
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => {
        calls.push('remove');
        return false;
      },
      invoke: async (command: string) => {
        calls.push(command);
        return { destroyed: [], failures: [] };
      },
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: (message: string, level: string) => statuses.push([message, level]),
      syncProjectBrowser: () => calls.push('sync'),
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => {
        calls.push('close');
        return true;
      },
      state: { activeThreadId: thread.id },
      markActiveSurface: () => calls.push('surface'),
    });

    await expect(closeBrowserPane(thread)).resolves.toBe(false);
    expect(calls).toEqual(['remove']);
    expect(statuses).toEqual([[
      'browser pane close failed before native teardown: browser control resource removal was not confirmed',
      'error',
    ]]);
    expect(tab.created).toBe(true);
  });

  it('skips native pane destruction for zero tabs and clears the pane guard on transport failure', async () => {
    const thread: BrowserPaneThreadFixture = { id: 'web-pane', kind: 'web', projectId: 'project-a', worktreePath: '/workspace' };
    const project = { id: 'project-a' };
    const emptyCalls: string[] = [];
    const emptyCloseBrowserPane = compileFunction<
      (thread: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...browserLifecycleHarness(),
      findProject: () => project,
      ensureBrowserModel: () => ({ tabs: [] }),
      invoke: async () => emptyCalls.push('invoke'),
      browserLabelForTab: () => 'unused',
      setStatus: () => {},
      saveWorkspaceSoon: () => emptyCalls.push('save'),
      stageBrowserSurface: () => emptyCalls.push('stage'),
      closeThread: () => { emptyCalls.push('close'); return true; },
      state: { activeThreadId: null },
      markActiveSurface: () => {},
    });
    await expect(emptyCloseBrowserPane(thread)).resolves.toBe(true);
    expect(emptyCalls).toEqual(['save', 'stage', 'close']);

    const tabs = [{ id: 'tab-a', created: true, loading: true }];
    const statuses: Array<[string, string]> = [];
    const failureCalls: string[] = [];
    const lifecycle = browserLifecycleHarness();
    const failedCloseBrowserPane = compileFunction<
      (thread: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => ({ tabs }),
      invoke: async (command: string) => {
        failureCalls.push(command);
        throw new Error('native unavailable');
      },
      browserLabelForTab: () => 'project-a:tab-a',
      setStatus: (text: string, level: string) => statuses.push([text, level]),
      saveWorkspaceSoon: () => failureCalls.push('save'),
      stageBrowserSurface: () => failureCalls.push('stage'),
      closeThread: () => { failureCalls.push('close'); return true; },
      syncProjectBrowser: () => failureCalls.push('sync'),
      state: { activeThreadId: 'web-pane' },
      markActiveSurface: () => failureCalls.push('surface'),
    });
    await expect(failedCloseBrowserPane(thread)).resolves.toBe(false);
    expect(tabs).toEqual([{ id: 'tab-a', created: true, loading: true }]);
    expect(failureCalls).toEqual(['browser_destroy_many']);
    expect(lifecycle.browserPaneLifecycle(thread).tearingDown).toBe(false);
    expect(statuses).toEqual([[
      'browser pane close failed before structured teardown outcome: native unavailable',
      'error',
    ]]);
  });

  it('removes phantom-live state when partial pane teardown cannot be fully recovered', async () => {
    const thread: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/workspace',
    };
    const project = { id: 'project-a' };
    const tabs = [
      {
        id: 'tab-a',
        created: true,
        loading: true,
        url: 'https://a.example/current',
        title: 'A current',
        history: ['https://a.example', 'https://a.example/current'],
        historyIndex: 1,
      },
      {
        id: 'tab-b',
        created: true,
        loading: false,
        url: 'https://b.example',
        title: 'B home',
        history: ['https://b.example'],
        historyIndex: 0,
      },
    ];
    const browser = { tabs, activeTabId: 'tab-a' };
    const nativeViews = new Set(['project-a:tab-a', 'project-a:tab-b']);
    const calls: string[] = [];
    const statuses: Array<[string, string]> = [];
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tabs[0]), {
      nativeLabel: 'project-a:tab-a',
      liveGeneration: 1,
      viewLive: true,
    });
    Object.assign(lifecycle.browserTabLifecycle(tabs[1]), {
      nativeLabel: 'project-a:tab-b',
      liveGeneration: 1,
      viewLive: true,
    });
    const closeBrowserPane = compileFunction<
      (value: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => browser,
      invoke: async (command: string, args: { labels?: string[]; label?: string }) => {
        if (command === 'browser_destroy_many') {
          calls.push(`${command}:${args.labels?.join(',')}`);
          nativeViews.delete('project-a:tab-a');
          return {
            destroyed: ['project-a:tab-a'],
            failures: [{
              label: 'project-a:tab-b',
              error: 'destroy failed at project-a:tab-b',
            }],
          };
        }
        if (command === 'browser_navigate') {
          calls.push(`${command}:${args.label}`);
          if (args.label === 'project-a:tab-a') {
            throw new Error('tab-a restore unavailable');
          }
          nativeViews.add(String(args.label));
          return {};
        }
        throw new Error(`unexpected command ${command}`);
      },
      browserLabelForTab: (_: typeof project, tab: { id: string }) => `${project.id}:${tab.id}`,
      nativeBrowserLabel: (label: string) => label,
      installBrowserAutomationForPair: async (pair: { tab: { id: string } }) => {
        calls.push(`restore-control:${pair.tab.id}`);
        return true;
      },
      setStatus: (text: string, level: string) => statuses.push([text, level]),
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => { calls.push('close'); return true; },
      syncProjectBrowser: () => calls.push('sync'),
      state: { activeThreadId: 'web-pane' },
      markActiveSurface: () => calls.push('surface'),
    });

    await expect(closeBrowserPane(thread)).resolves.toBe(false);
    expect(browser.activeTabId).toBe('tab-a');
    expect(tabs).toEqual([
      {
        id: 'tab-a',
        created: false,
        loading: false,
        url: 'https://a.example/current',
        title: 'A current',
        history: ['https://a.example', 'https://a.example/current'],
        historyIndex: 1,
      },
      {
        id: 'tab-b',
        created: true,
        loading: false,
        url: 'https://b.example',
        title: 'B home',
        history: ['https://b.example'],
        historyIndex: 0,
      },
    ]);
    expect(tabs.every((tab) => !tab.created || nativeViews.has(`project-a:${tab.id}`))).toBe(true);
    expect(calls).toEqual([
      'browser_destroy_many:project-a:tab-a,project-a:tab-b',
      'browser_navigate:project-a:tab-a',
      'sync',
      'save',
      'restore-control:tab-b',
    ]);
    expect(statuses).toEqual([[
      'browser pane close failed; native close failures: project-a:tab-b: destroy failed at project-a:tab-b; recreated 0/1 confirmed-destroyed live tabs; recreation failures: tab-a: tab-a restore unavailable',
      'error',
    ]]);
  });

  it('reconciles the original live tabs and active tab after partial pane teardown', async () => {
    const thread: BrowserPaneThreadFixture = {
      id: 'web-pane',
      kind: 'web',
      projectId: 'project-a',
      worktreePath: '/workspace',
    };
    const project = {
      id: 'project-a',
      browsersByWorktree: {} as Record<string, unknown>,
    };
    const tabs = [
      {
        id: 'tab-a',
        created: true,
        loading: true,
        url: 'https://a.example',
        title: 'A home',
        history: ['https://a.example'],
        historyIndex: 0,
      },
      {
        id: 'tab-b',
        created: true,
        loading: false,
        url: 'https://b.example/current',
        title: 'B current',
        history: ['https://b.example', 'https://b.example/current'],
        historyIndex: 1,
      },
      {
        id: 'tab-c',
        created: false,
        loading: false,
        url: 'https://c.example',
        title: 'C dormant',
        history: ['https://c.example'],
        historyIndex: 0,
      },
    ];
    const browser = { tabs, activeTabId: 'tab-b' };
    project.browsersByWorktree['/workspace'] = browser;
    const nativeViews = new Set(['project-a:tab-a', 'project-a:tab-b']);
    const calls: string[] = [];
    const statuses: Array<[string, string]> = [];
    const lifecycle = browserLifecycleHarness();
    Object.assign(lifecycle.browserTabLifecycle(tabs[0]), {
      generation: 3,
      nativeLabel: 'project-a:tab-a',
      liveGeneration: 3,
      liveUrl: tabs[0].url,
      liveNavigationToken: 'tab-a-token',
      eventUrl: tabs[0].url,
      viewLive: true,
    });
    Object.assign(lifecycle.browserTabLifecycle(tabs[1]), {
      generation: 7,
      invalidationGeneration: 2,
      nativeLabel: 'project-a:tab-b',
      liveGeneration: 7,
      controlGeneration: 13,
      liveUrl: tabs[1].url,
      liveNavigationToken: 'tab-b-token',
      eventUrl: tabs[1].url,
      viewLive: true,
    });
    const closeBrowserPane = compileFunction<
      (value: BrowserPaneThreadFixture) => Promise<boolean>
    >(functionSource(mainJs, 'closeBrowserPane'), {
      ...lifecycle,
      findProject: () => project,
      ensureBrowserModel: () => browser,
      invoke: async (command: string, args: { labels?: string[]; label?: string }) => {
        if (command === 'browser_destroy_many') {
          calls.push(`${command}:${args.labels?.join(',')}`);
          nativeViews.delete('project-a:tab-a');
          return {
            destroyed: ['project-a:tab-a', 'project-a:tab-c'],
            failures: [{
              label: 'project-a:tab-b',
              error: 'destroy failed at project-a:tab-b',
            }],
          };
        }
        if (command === 'browser_navigate') {
          calls.push(`${command}:${args.label}`);
          nativeViews.add(String(args.label));
          return {};
        }
        throw new Error(`unexpected command ${command}`);
      },
      browserLabelForTab: (_: typeof project, tab: { id: string }) => `${project.id}:${tab.id}`,
      nativeBrowserLabel: (label: string) => label,
      installBrowserAutomationForPair: async (pair: { tab: { id: string } }) => {
        calls.push(`restore-control:${pair.tab.id}`);
        return true;
      },
      setStatus: (text: string, level: string) => statuses.push([text, level]),
      saveWorkspaceSoon: () => calls.push('save'),
      stageBrowserSurface: () => calls.push('stage'),
      closeThread: () => { calls.push('close'); return true; },
      syncProjectBrowser: () => calls.push('sync'),
      state: { activeThreadId: 'web-pane' },
      markActiveSurface: () => calls.push('surface'),
    });

    await expect(closeBrowserPane(thread)).resolves.toBe(false);
    expect(browser.activeTabId).toBe('tab-b');
    expect(tabs).toEqual([
      {
        id: 'tab-a',
        created: true,
        loading: false,
        url: 'https://a.example',
        title: 'A home',
        history: ['https://a.example'],
        historyIndex: 0,
      },
      {
        id: 'tab-b',
        created: true,
        loading: false,
        url: 'https://b.example/current',
        title: 'B current',
        history: ['https://b.example', 'https://b.example/current'],
        historyIndex: 1,
      },
      {
        id: 'tab-c',
        created: false,
        loading: false,
        url: 'https://c.example',
        title: 'C dormant',
        history: ['https://c.example'],
        historyIndex: 0,
      },
    ]);
    expect(nativeViews).toEqual(new Set(['project-a:tab-a', 'project-a:tab-b']));
    expect(calls).toEqual([
      'browser_destroy_many:project-a:tab-a,project-a:tab-b,project-a:tab-c',
      'browser_navigate:project-a:tab-a',
      'sync',
      'save',
      'restore-control:tab-a',
      'restore-control:tab-b',
    ]);
    expect(statuses).toEqual([[
      'browser pane close failed; native close failures: project-a:tab-b: destroy failed at project-a:tab-b; recreated 1/1 confirmed-destroyed live tabs',
      'error',
    ]]);
    expect(lifecycle.browserTabLifecycle(tabs[1])).toMatchObject({
      generation: 7,
      invalidationGeneration: 2,
      nativeLabel: 'project-a:tab-b',
      liveGeneration: 7,
      controlGeneration: 13,
      liveUrl: 'https://b.example/current',
      liveNavigationToken: 'tab-b-token',
      eventUrl: 'https://b.example/current',
      viewLive: true,
    });
    const focusHandlers = browserNativeEventHandlers({
      lifecycle,
      project,
      worktreePath: '/workspace',
      browser,
      tab: tabs[1],
      pane: thread,
      nativeLabel: 'project-a:tab-b',
    });
    expect(focusHandlers.handleBrowserFocus({
      payload: {
        label: 'project-a:tab-b',
        url: 'https://b.example/current',
        generation: 7,
        navigationToken: 'tab-b-token',
      },
    })).toBe(true);
  });

  it('routes every thread close entry point through native-aware teardown', async () => {
    const requestThreadClose = compileFunction<
      (thread: { id: string; kind: string } | null) => Promise<boolean>
    >(functionSource(mainJs, 'requestThreadClose'), {
      closeBrowserPane: async () => true,
      closeThread: () => true,
    });
    await expect(requestThreadClose(null)).resolves.toBe(false);
    await expect(requestThreadClose({ id: 'web', kind: 'web' })).resolves.toBe(true);
    await expect(requestThreadClose({ id: 'shell', kind: 'shell' })).resolves.toBe(true);

    const armSessionClose = functionSource(mainJs, 'armSessionClose');
    expect(armSessionClose).toContain('result = onConfirm();');
    expect(armSessionClose).toContain('if (succeeded === false) restoreFocusIfNeeded();');
    expect(armSessionClose).toContain('reportCloseFailure(error);');
    expect(mainJs).toContain('return requestThreadClose(thread);');
    expect(mainJs).toContain('requestThreadClose(findThread(state.activeThreadId))');
    expect(mainJs).toMatch(
      /btn\.addEventListener\("click", async function \(event\) \{ if \(event\.target.*await closeBrowserTab\(project, tab\.id\); else await activateBrowserTab\(project, tab\.id\); \}\)/,
    );
  });
});
