import { describe, it, expect, vi } from 'vitest';
import {
  mainJs,
  nativeLib,
  nativeFocus,
  functionSource,
  rustFunctionSource,
  compileFunction,
  type BrowserNavigationTab,
  browserNativeEventHandlers,
  browserFocusFixture,
  tauriHandlerNames,
} from './harness.js';

describe('Tauri native browser lifecycle', () => {
  it('ignores a queued focus event after ambiguous navigation retirement', async () => {
    const fixture = browserFocusFixture();
    let removalCalls = 0;
    const discardObsoleteBrowserNavigation = compileFunction<
      (context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'discardObsoleteBrowserNavigation'), {
      ...fixture.lifecycle,
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => {
        removalCalls += 1;
        throw new Error('control resource was already removed before dispatch');
      },
      invoke: async () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
      setStatus: () => {},
      boundedBrowserError: compileFunction<
        (error: unknown) => string
      >(functionSource(mainJs, 'boundedBrowserError'), {}),
    });

    await expect(discardObsoleteBrowserNavigation({
      project: fixture.project,
      worktreePath: '/workspace',
      browser: fixture.browser,
      pane: fixture.pane,
      tab: fixture.tab,
      generation: 3,
      label: 'native-tab-a',
      previousCreated: true,
      previousLoading: false,
      previousTitle: 'Current title',
      previousUrl: 'https://current.example',
      previousHistory: ['https://current.example'],
      previousHistoryIndex: 0,
      controlResourceRemoved: true,
      ambiguousAfterDispatch: true,
    })).resolves.toBe(true);
    expect(removalCalls).toBe(0);

    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(false);
    expect(fixture.handlers.calls).toEqual([]);
  });

  it('ignores focus from a stale native view when ambiguous destroy fails', async () => {
    const fixture = browserFocusFixture();
    const discardObsoleteBrowserNavigation = compileFunction<
      (context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'discardObsoleteBrowserNavigation'), {
      ...fixture.lifecycle,
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => true,
      invoke: async (command: string) => {
        if (command === 'browser_destroy') throw new Error('destroy failed');
      },
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
      setStatus: () => {},
      boundedBrowserError: compileFunction<
        (error: unknown) => string
      >(functionSource(mainJs, 'boundedBrowserError'), {}),
    });

    await expect(discardObsoleteBrowserNavigation({
      project: fixture.project,
      worktreePath: '/workspace',
      browser: fixture.browser,
      pane: fixture.pane,
      tab: fixture.tab,
      generation: 3,
      label: 'native-tab-a',
      previousCreated: true,
      previousLoading: false,
      previousTitle: 'Current title',
      previousUrl: 'https://current.example',
      previousHistory: ['https://current.example'],
      previousHistoryIndex: 0,
      ambiguousAfterDispatch: true,
    })).resolves.toBe(false);

    fixture.tab.created = true;
    Object.assign(fixture.lifecycle.browserTabLifecycle(fixture.tab), {
      generation: 4,
      nativeLabel: 'native-tab-a',
      liveGeneration: 4,
      liveUrl: 'https://current.example',
      liveNavigationToken: 'replacement-token',
      eventUrl: 'https://current.example',
      viewLive: true,
    });
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(false);
    expect(fixture.handlers.calls).toEqual([]);
  });

  it('quarantines unconfirmed cleanup of an obsolete navigation resource', async () => {
    const fixture = browserFocusFixture();
    Object.assign(fixture.lifecycle.browserTabLifecycle(fixture.tab), {
      controlGeneration: 9,
    });
    const discardObsoleteBrowserNavigation = compileFunction<
      (context: Record<string, unknown>) => Promise<boolean>
    >(functionSource(mainJs, 'discardObsoleteBrowserNavigation'), {
      ...fixture.lifecycle,
      invalidateBrowserAutomation: async () => true,
      removeBrowserControlResource: async () => false,
      invoke: async () => {},
      syncProjectBrowser: () => {},
      saveWorkspaceSoon: () => {},
      setStatus: () => {},
      boundedBrowserError: compileFunction<
        (error: unknown) => string
      >(functionSource(mainJs, 'boundedBrowserError'), {}),
    });

    await expect(discardObsoleteBrowserNavigation({
      project: fixture.project,
      worktreePath: '/workspace',
      browser: fixture.browser,
      pane: fixture.pane,
      tab: fixture.tab,
      generation: 3,
      label: 'native-tab-a',
      previousCreated: true,
      previousLoading: false,
      previousTitle: 'Current title',
      previousUrl: 'https://current.example',
      previousHistory: ['https://current.example'],
      previousHistoryIndex: 0,
      ambiguousAfterDispatch: true,
    })).resolves.toBe(true);

    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      controlGeneration: 0,
      quarantinedControlGeneration: 9,
    });
  });

  it('focuses only the valid live current native browser view', () => {
    const fixture = browserFocusFixture();
    const validFocusEvent = () => ({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 3,
        navigationToken: 'current-token',
      },
    });

    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'wrong-label',
        url: 'https://current.example',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(false);
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 2,
        navigationToken: 'current-token',
      },
    })).toBe(false);
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 3,
        navigationToken: 'stale-token',
      },
    })).toBe(false);
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        navigationToken: 'current-token',
      },
    })).toBe(false);
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        generation: 3,
      },
    })).toBe(false);
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(false);
    fixture.tab.created = false;
    expect(fixture.handlers.handleBrowserFocus(validFocusEvent())).toBe(false);
    fixture.tab.created = true;
    fixture.lifecycle.browserTabLifecycle(fixture.tab).viewLive = false;
    expect(fixture.handlers.handleBrowserFocus(validFocusEvent())).toBe(false);
    fixture.lifecycle.browserTabLifecycle(fixture.tab).viewLive = true;
    fixture.lifecycle.browserTabLifecycle(fixture.tab).closing = true;
    expect(fixture.handlers.handleBrowserFocus(validFocusEvent())).toBe(false);
    fixture.lifecycle.browserTabLifecycle(fixture.tab).closing = false;
    fixture.pane.hidden = true;
    expect(fixture.handlers.handleBrowserFocus(validFocusEvent())).toBe(false);
    fixture.pane.hidden = false;
    fixture.browser.tabs = [{ ...fixture.tab }];
    expect(fixture.handlers.handleBrowserFocus(validFocusEvent())).toBe(false);
    fixture.browser.tabs = [fixture.tab];
    expect(fixture.handlers.calls).toEqual([]);

    expect(fixture.handlers.handleBrowserFocus(validFocusEvent())).toBe(true);
    expect(fixture.handlers.calls).toEqual([
      'surface:browser',
      'focus:web-pane',
      'publish',
    ]);
  });

  it.each([
    ['pushState', 'https://current.example/account?view=details'],
    ['hash', 'https://current.example/#details'],
  ])('adopts a current same-document %s route URL without focus handoff', (_kind, url) => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url,
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe(url);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 4,
      liveUrl: url,
      eventUrl: url,
    });
    expect(fixture.handlers.calls).toEqual([
      'render',
      'sync-url',
      'save',
      'publish',
    ]);
  });

  it('treats a same-origin mismatched focus URL as document replacement', async () => {
    const fixture = browserFocusFixture();
    const url = 'https://current.example/account?view=details';

    await expect(Promise.resolve(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url,
        title: 'Account details',
        generation: 3,
        navigationToken: 'current-token',
      },
    }))).resolves.toBe(true);
    expect(fixture.tab.url).toBe('https://current.example');
    expect(fixture.state.activeThreadId).toBe('terminal-pane');
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 4,
      controlGeneration: 0,
      liveGeneration: 0,
      liveNavigationToken: null,
      eventUrl: null,
    });
    expect(fixture.handlers.calls).toEqual([
      `rotate:${url}`,
    ]);
  });

  it('keeps same-document route adoption separate from browser focus handoff', () => {
    const fixture = browserFocusFixture();
    const url = 'https://current.example/account?view=details';

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url,
        title: '  Account details  ',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe(url);
    expect(fixture.tab.title).toBe('Account details');
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
    ]);
    expect(fixture.tab.historyIndex).toBe(1);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 4,
      liveUrl: url,
      eventUrl: url,
    });
    expect(fixture.handlers.calls).toEqual([
      'render',
      'sync-url',
      'save',
      'publish',
    ]);

    fixture.handlers.calls.length = 0;
    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url,
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.handlers.calls).toEqual([
      'surface:browser',
      'focus:web-pane',
      'publish',
    ]);
  });

  it('adopts background same-document route updates without foreground focus handoff', () => {
    const fixture = browserFocusFixture();
    const url = 'https://current.example/account?view=details';
    fixture.state.activeProjectId = 'other-project';

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url,
        title: '  Account details  ',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe(url);
    expect(fixture.tab.title).toBe('Account details');
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
    ]);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 4,
      liveUrl: url,
      eventUrl: url,
    });
    expect(fixture.state.activeThreadId).toBe('terminal-pane');
    expect(fixture.handlers.calls).toEqual([
      'save',
      'publish',
    ]);
  });

  it('updates a bounded title from an exact current focus event without replacing the live URL', () => {
    const fixture = browserFocusFixture();
    const rawTitle = `  ${'Retitled current page '.repeat(40).trim()}  `;
    const expectedTitle = 'Retitled current page '.repeat(40).trim().slice(0, 512);

    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example',
        title: rawTitle,
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe('https://current.example');
    expect(fixture.tab.title).toBe(expectedTitle);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      liveUrl: 'https://current.example',
      eventUrl: 'https://current.example',
    });
    expect(fixture.handlers.calls).toEqual([
      'render',
      'save',
      'surface:browser',
      'focus:web-pane',
      'publish',
    ]);
  });

  it('accepts repeated same-document route updates when the source change title is unavailable', () => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'Details title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    fixture.handlers.calls.length = 0;

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=billing',
        title: '   ',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe('https://current.example/account?view=billing');
    expect(fixture.tab.title).toBe('title:https://current.example/account?view=billing');
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
      'https://current.example/account?view=billing',
    ]);
    expect(fixture.tab.historyIndex).toBe(2);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 5,
      liveUrl: 'https://current.example/account?view=billing',
      eventUrl: 'https://current.example/account?view=billing',
    });
    expect(fixture.handlers.calls).toEqual([
      'render',
      'sync-url',
      'save',
      'publish',
    ]);
  });

  it('records a validated same-document route URL in tab history', () => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'History title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe('https://current.example/account?view=details');
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
    ]);
    expect(fixture.tab.historyIndex).toBe(1);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 4,
    });
  });

  it('deduplicates duplicate same-document route events against the current history entry', () => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'Details title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    fixture.handlers.calls.length = 0;

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'Details title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
    ]);
    expect(fixture.tab.historyIndex).toBe(1);
    expect(fixture.handlers.calls).toEqual([
      'publish',
    ]);
  });

  it('rejects the old provider generation until the replacement upsert publishes a same-document route URL', async () => {
    const fixture = browserFocusFixture();
    const lifecycle = fixture.lifecycle.browserTabLifecycle(fixture.tab);
    lifecycle.controlGeneration = 9;
    const upserts: Array<{
      resource: Record<string, unknown>;
      resolve: (value: { generation: number }) => void;
    }> = [];
    const publishBrowserControlResource = compileFunction<
      (pair: {
        project: { id: string; root?: string; browsersByWorktree?: Record<string, unknown> };
        worktreePath: string;
        browser: typeof fixture.browser;
        tab: BrowserNavigationTab;
      }) => Promise<boolean>
    >(functionSource(mainJs, 'publishBrowserControlResource'), {
      browserTabIsClosing: fixture.lifecycle.browserTabIsClosing,
      browserTabLifecycle: fixture.lifecycle.browserTabLifecycle,
      ensureBrowserControlProvider: async () => ({ providerId: 'desktop-1', projectRoot: '/project' }),
      browserControlResource: (pair: {
        project: { id: string; root?: string; browsersByWorktree?: Record<string, unknown> };
        worktreePath: string;
        browser: typeof fixture.browser;
        tab: BrowserNavigationTab;
      }, status: { providerId: string; projectRoot: string }) => {
        const state = fixture.lifecycle.browserTabLifecycle(pair.tab);
        return {
          id: pair.tab.id,
          kind: 'browser_tab',
          generation: state.controlGeneration || state.liveGeneration || state.pendingGeneration || state.generation,
          providerId: status.providerId,
          webviewLabel: state.nativeLabel,
          projectRoot: status.projectRoot,
          worktreeRoot: pair.worktreePath,
          url: pair.tab.url || 'about:blank',
          title: pair.tab.title || '',
          loading: !!pair.tab.loading,
          viewport: { width: 800, height: 600 },
        };
      },
      invoke: async (command: string, args: Record<string, unknown>) => {
        expect(command).toBe('control_provider_upsert');
        return await new Promise((resolve) => {
          upserts.push({
            resource: (args as { resource: Record<string, unknown> }).resource,
            resolve: (value) => resolve(value),
          });
        });
      },
    });
    const handlers = browserNativeEventHandlers({
      lifecycle: fixture.lifecycle,
      project: fixture.project,
      worktreePath: '/workspace',
      browser: fixture.browser,
      tab: fixture.tab,
      pane: fixture.pane,
      state: fixture.state,
      publishBrowserControlResource,
    });
    const completions: unknown[] = [];
    const runBrowserLifecycleOperation = vi.fn(async () => ({ ok: true }));
    const handleBrowserProviderEffect = compileFunction<
      (event: { payload: Record<string, unknown> }) => Promise<boolean>
    >(functionSource(mainJs, 'handleBrowserProviderEffect'), {
      browserControlPairByTabId: (tabId: string, projectRoot: string) => (
        tabId === fixture.tab.id && projectRoot === fixture.project.root
          ? {
            project: fixture.project,
            worktreePath: '/workspace',
            browser: fixture.browser,
            tab: fixture.tab,
          }
          : null
      ),
      state: { projects: [fixture.project] },
      browserControlProviders: new Map([[fixture.project.root, {
        status: { projectRoot: fixture.project.root },
      }]]),
      browserTabLifecycle: fixture.lifecycle.browserTabLifecycle,
      completeBrowserProviderEffect: async (_project: unknown, result: unknown) => { completions.push(result); },
      browserProviderOperationPreflight: () => 'lifecycle',
      runBrowserLifecycleOperation,
      installBrowserAutomationForPair: vi.fn(),
      awaitBrowserAutomationResult: vi.fn(),
      invoke: vi.fn(),
      browserLabelForTab: () => 'native-tab-a',
      PsycheControl: { browserAutomationSource: () => '' },
      browserAutomationDispatchScript: () => '',
      canonicalizeBrowserSemanticSnapshot: vi.fn(),
      canonicalizeBrowserScriptResult: vi.fn(),
      canonicalizeBrowserActionResult: vi.fn(),
      quarantineBrowserAutomation: vi.fn(),
      browserNativeScriptError: compileFunction<
        (error: unknown) => Error
      >(functionSource(mainJs, 'browserNativeScriptError'), {}),
    });

    expect(handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'Provider title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.url).toBe('https://current.example/account?view=details');
    expect(fixture.tab.title).toBe('Provider title');
    expect(lifecycle).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 10,
      liveUrl: 'https://current.example/account?view=details',
      eventUrl: 'https://current.example/account?view=details',
    });
    await vi.waitFor(() => expect(upserts).toHaveLength(1));
    expect(upserts[0]?.resource).toMatchObject({
      generation: 10,
      url: 'https://current.example/account?view=details',
      title: 'Provider title',
    });

    await expect(handleBrowserProviderEffect({
      payload: {
        actionId: 'stale-generation',
        tabId: fixture.tab.id,
        projectRoot: fixture.project.root,
        generation: 9,
        operation: { kind: 'action', action: { kind: 'reload' } },
      },
    })).resolves.toBe(false);
    expect(runBrowserLifecycleOperation).not.toHaveBeenCalled();
    expect(completions).toContainEqual({
      actionId: 'stale-generation',
      status: 'failed',
      code: 'resource_replaced',
      message: 'browser tab generation was replaced',
    });

    upserts[0]?.resolve({ generation: 12 });
    await vi.waitFor(() => expect(lifecycle.controlGeneration).toBe(12));

    await expect(handleBrowserProviderEffect({
      payload: {
        actionId: 'published-generation',
        tabId: fixture.tab.id,
        projectRoot: fixture.project.root,
        generation: 12,
        operation: { kind: 'action', action: { kind: 'reload' } },
      },
    })).resolves.toBe(true);
    expect(runBrowserLifecycleOperation).toHaveBeenCalledOnce();
    expect(completions).toContainEqual({
      actionId: 'published-generation',
      status: 'succeeded',
      value: { ok: true },
    });
  });

  it('accepts successive same-document route events with one native generation and keeps provider generations monotonic', async () => {
    const fixture = browserFocusFixture();
    const lifecycle = fixture.lifecycle.browserTabLifecycle(fixture.tab);
    lifecycle.controlGeneration = 9;
    const calls: string[] = [];
    const upserts: Array<{
      resource: Record<string, unknown>;
      resolve: (value: { generation: number }) => void;
    }> = [];
    const publishBrowserControlResource = compileFunction<
      (pair: {
        project: { id: string; root?: string; browsersByWorktree?: Record<string, unknown> };
        worktreePath: string;
        browser: typeof fixture.browser;
        tab: BrowserNavigationTab;
      }) => Promise<boolean>
    >(functionSource(mainJs, 'publishBrowserControlResource'), {
      browserTabIsClosing: fixture.lifecycle.browserTabIsClosing,
      browserTabLifecycle: fixture.lifecycle.browserTabLifecycle,
      ensureBrowserControlProvider: async () => ({ providerId: 'desktop-1', projectRoot: '/project' }),
      browserControlResource: (pair: {
        project: { id: string; root?: string; browsersByWorktree?: Record<string, unknown> };
        worktreePath: string;
        browser: typeof fixture.browser;
        tab: BrowserNavigationTab;
      }, status: { providerId: string; projectRoot: string }) => {
        const state = fixture.lifecycle.browserTabLifecycle(pair.tab);
        return {
          id: pair.tab.id,
          kind: 'browser_tab',
          generation: state.controlGeneration || state.liveGeneration || state.pendingGeneration || state.generation,
          providerId: status.providerId,
          webviewLabel: state.nativeLabel,
          projectRoot: status.projectRoot,
          worktreeRoot: pair.worktreePath,
          url: pair.tab.url || 'about:blank',
          title: pair.tab.title || '',
          loading: !!pair.tab.loading,
          viewport: { width: 800, height: 600 },
        };
      },
      invoke: async (command: string, args: Record<string, unknown>) => {
        if (command === 'control_provider_upsert') {
          calls.push('control_provider_upsert');
          return await new Promise((resolve) => {
            upserts.push({
              resource: (args as { resource: Record<string, unknown> }).resource,
              resolve: (value) => resolve(value),
            });
          });
        }
        calls.push(`${command}:${(args as { generation: number }).generation}`);
        return true;
      },
    });
    const handlers = browserNativeEventHandlers({
      lifecycle: fixture.lifecycle,
      project: fixture.project,
      worktreePath: '/workspace',
      browser: fixture.browser,
      tab: fixture.tab,
      pane: fixture.pane,
      state: fixture.state,
      publishBrowserControlResource,
    });
    const completions: unknown[] = [];
    const runBrowserLifecycleOperation = vi.fn(async () => ({ ok: true }));
    const handleBrowserProviderEffect = compileFunction<
      (event: { payload: Record<string, unknown> }) => Promise<boolean>
    >(functionSource(mainJs, 'handleBrowserProviderEffect'), {
      browserControlPairByTabId: (tabId: string, projectRoot: string) => (
        tabId === fixture.tab.id && projectRoot === fixture.project.root
          ? {
            project: fixture.project,
            worktreePath: '/workspace',
            browser: fixture.browser,
            tab: fixture.tab,
          }
          : null
      ),
      state: { projects: [fixture.project] },
      browserControlProviders: new Map([[fixture.project.root, {
        status: { projectRoot: fixture.project.root },
      }]]),
      browserTabLifecycle: fixture.lifecycle.browserTabLifecycle,
      completeBrowserProviderEffect: async (_project: unknown, result: unknown) => { completions.push(result); },
      browserProviderOperationPreflight: () => 'lifecycle',
      runBrowserLifecycleOperation,
      installBrowserAutomationForPair: vi.fn(),
      awaitBrowserAutomationResult: vi.fn(),
      invoke: vi.fn(),
      browserLabelForTab: () => 'native-tab-a',
      PsycheControl: { browserAutomationSource: () => '' },
      browserAutomationDispatchScript: () => '',
      canonicalizeBrowserSemanticSnapshot: vi.fn(),
      canonicalizeBrowserScriptResult: vi.fn(),
      canonicalizeBrowserActionResult: vi.fn(),
      quarantineBrowserAutomation: vi.fn(),
      browserNativeScriptError: compileFunction<
        (error: unknown) => Error
      >(functionSource(mainJs, 'browserNativeScriptError'), {}),
    });

    expect(handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'Details title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    await vi.waitFor(() => expect(upserts).toHaveLength(1));
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
    ]);
    expect(fixture.tab.title).toBe('Details title');
    expect(lifecycle).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 10,
      liveUrl: 'https://current.example/account?view=details',
    });
    expect(upserts[0]?.resource).toMatchObject({
      generation: 10,
      url: 'https://current.example/account?view=details',
      title: 'Details title',
    });
    await expect(handleBrowserProviderEffect({
      payload: {
        actionId: 'stale-generation-9',
        tabId: fixture.tab.id,
        projectRoot: fixture.project.root,
        generation: 9,
        operation: { kind: 'action', action: { kind: 'reload' } },
      },
    })).resolves.toBe(false);

    expect(handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=billing',
        title: 'Billing title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    await vi.waitFor(() => expect(upserts).toHaveLength(2));
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=details',
      'https://current.example/account?view=billing',
    ]);
    expect(fixture.tab.title).toBe('Billing title');
    expect(lifecycle).toMatchObject({
      generation: 3,
      liveGeneration: 3,
      controlGeneration: 11,
      liveUrl: 'https://current.example/account?view=billing',
    });
    expect(upserts[1]?.resource).toMatchObject({
      generation: 11,
      url: 'https://current.example/account?view=billing',
      title: 'Billing title',
    });

    upserts[0]?.resolve({ generation: 10 });
    await vi.waitFor(() => expect(calls).toContain('control_provider_remove:10'));
    expect(lifecycle.controlGeneration).toBe(11);

    await expect(handleBrowserProviderEffect({
      payload: {
        actionId: 'stale-generation-10',
        tabId: fixture.tab.id,
        projectRoot: fixture.project.root,
        generation: 10,
        operation: { kind: 'action', action: { kind: 'reload' } },
      },
    })).resolves.toBe(false);
    expect(runBrowserLifecycleOperation).not.toHaveBeenCalled();

    upserts[1]?.resolve({ generation: 13 });
    await vi.waitFor(() => expect(lifecycle.controlGeneration).toBe(13));

    await expect(handleBrowserProviderEffect({
      payload: {
        actionId: 'published-generation',
        tabId: fixture.tab.id,
        projectRoot: fixture.project.root,
        generation: 13,
        operation: { kind: 'action', action: { kind: 'reload' } },
      },
    })).resolves.toBe(true);
    expect(runBrowserLifecycleOperation).toHaveBeenCalledOnce();
    expect(completions).toEqual(expect.arrayContaining([
      {
        actionId: 'stale-generation-9',
        status: 'failed',
        code: 'resource_replaced',
        message: 'browser tab generation was replaced',
      },
      {
        actionId: 'stale-generation-10',
        status: 'failed',
        code: 'resource_replaced',
        message: 'browser tab generation was replaced',
      },
      {
        actionId: 'published-generation',
        status: 'succeeded',
        value: { ok: true },
      },
    ]));
  });

  it('truncates stale forward history before appending a new same-document route URL', () => {
    const fixture = browserFocusFixture();
    fixture.tab.history = [
      'https://current.example',
      'https://current.example/account?view=details',
      'https://current.example/account?view=security',
    ];
    fixture.tab.historyIndex = 0;
    fixture.tab.url = 'https://current.example';
    Object.assign(fixture.lifecycle.browserTabLifecycle(fixture.tab), {
      liveUrl: 'https://current.example',
      eventUrl: 'https://current.example',
    });

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=billing',
        title: 'Billing title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=billing',
    ]);
    expect(fixture.tab.historyIndex).toBe(1);
  });

  it('repairs mismatched current history before appending a new same-document route URL', () => {
    const fixture = browserFocusFixture();
    fixture.tab.history = [
      'https://current.example',
      'https://current.example/account?view=details',
    ];
    fixture.tab.historyIndex = 1;
    fixture.tab.url = 'https://current.example';
    Object.assign(fixture.lifecycle.browserTabLifecycle(fixture.tab), {
      liveUrl: 'https://current.example',
      eventUrl: 'https://current.example',
    });

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=billing',
        title: 'Billing title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    expect(fixture.tab.history).toEqual([
      'https://current.example',
      'https://current.example/account?view=billing',
    ]);
    expect(fixture.tab.historyIndex).toBe(1);
  });

  it('lets the current browser history controls consume route-synchronized entries', async () => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserRoute({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/account?view=details',
        title: 'Focus title',
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(true);
    const pair = {
      project: fixture.project,
      worktreePath: '/workspace',
      tab: fixture.tab,
    };
    const navigations: Array<[string, Record<string, unknown>]> = [];
    const run = compileFunction<
      (
        pair: {
          project: typeof fixture.project;
          worktreePath: string;
          tab: BrowserNavigationTab;
        },
        effect: Record<string, unknown>,
      ) => Promise<unknown>
    >(functionSource(mainJs, 'runBrowserLifecycleOperation'), {
      state: { activeProjectId: fixture.project.id },
      activeProject: () => fixture.project,
      activeWorkspaceRoot: () => '/workspace',
      navigateBrowser: async (url: string, options: Record<string, unknown>) => {
        navigations.push([url, options]);
        fixture.tab.url = url;
        fixture.tab.title = url;
        if (typeof options.historyIndex === 'number') fixture.tab.historyIndex = options.historyIndex;
        return true;
      },
      browserTabLifecycle: fixture.lifecycle.browserTabLifecycle,
      closeBrowserTab: async () => true,
      invoke: async () => ({}),
      ambiguousBrowserLifecycle: Function(
        `return (${functionSource(mainJs, 'ambiguousBrowserLifecycle')});`,
      )(),
    });

    await expect(run(pair, { operation: { action: { kind: 'back' } } })).resolves.toMatchObject({
      url: 'https://current.example',
      historyIndex: 0,
    });
    await expect(run(pair, { operation: { action: { kind: 'forward' } } })).resolves.toMatchObject({
      url: 'https://current.example/account?view=details',
      historyIndex: 1,
    });
    expect(navigations).toEqual([
      ['https://current.example', { tabId: 'tab-a', fromHistory: true, historyIndex: 0 }],
      ['https://current.example/account?view=details', { tabId: 'tab-a', fromHistory: true, historyIndex: 1 }],
    ]);
  });

  it('rotates authority instead of adopting a cross-origin focus URL', async () => {
    const fixture = browserFocusFixture();
    const url = 'https://account.example.net/dashboard';

    await expect(Promise.resolve(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url,
        generation: 3,
        navigationToken: 'current-token',
      },
    }))).resolves.toBe(true);
    expect(fixture.tab.url).toBe('https://current.example');
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 4,
      controlGeneration: 0,
      liveGeneration: 0,
      liveNavigationToken: null,
      eventUrl: null,
    });
    expect(fixture.handlers.calls).toEqual([
      `rotate:${url}`,
    ]);
  });

  it('rotates authority on a native cross-origin page-load signal', async () => {
    const fixture = browserFocusFixture();
    const url = 'https://account.example.net/dashboard';

    await expect(Promise.resolve(fixture.handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url,
        phase: 'started',
      },
    }))).resolves.toBe(true);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 4,
      controlGeneration: 0,
      liveGeneration: 0,
      liveNavigationToken: null,
      eventUrl: null,
    });
    expect(fixture.handlers.calls).toEqual([
      `rotate:${url}`,
    ]);
  });

  it('rotates authority on a native same-origin full page-load replacement', async () => {
    const fixture = browserFocusFixture();
    fixture.tab.url = 'https://current.example/a';
    fixture.tab.history = ['https://current.example/a'];
    fixture.tab.historyIndex = 0;
    Object.assign(fixture.lifecycle.browserTabLifecycle(fixture.tab), {
      liveUrl: 'https://current.example/a',
      eventUrl: 'https://current.example/a',
    });
    const url = 'https://current.example/b';

    await expect(Promise.resolve(fixture.handlers.handleBrowserPageLoad({
      payload: {
        label: 'native-tab-a',
        url,
        phase: 'started',
      },
    }))).resolves.toBe(true);
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      generation: 4,
      controlGeneration: 0,
      liveGeneration: 0,
      liveNavigationToken: null,
      eventUrl: null,
    });
    expect(fixture.handlers.calls).toEqual([
      `rotate:${url}`,
    ]);
  });

  it.each([
    'not a URL',
    'javascript:alert(1)',
    'data:text/html,untrusted',
    'ftp://files.example.test/archive',
    'about:config',
  ])('rejects an invalid native focus URL %s', (url) => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url,
        generation: 3,
        navigationToken: 'current-token',
      },
    })).toBe(false);
    expect(fixture.tab.url).toBe('https://current.example');
  });

  it('rejects a same-document focus URL carrying a stale navigation token', () => {
    const fixture = browserFocusFixture();

    expect(fixture.handlers.handleBrowserFocus({
      payload: {
        label: 'native-tab-a',
        url: 'https://current.example/#stale',
        generation: 3,
        navigationToken: 'stale-token',
      },
    })).toBe(false);
    expect(fixture.tab.url).toBe('https://current.example');
    expect(fixture.lifecycle.browserTabLifecycle(fixture.tab)).toMatchObject({
      liveUrl: 'https://current.example',
      eventUrl: 'https://current.example',
    });
    expect(fixture.handlers.calls).toEqual([]);
  });

  it('documents the browser lifecycle source contract', () => {
    expect(nativeLib).toContain(
      'let title_script = browser_title_initialization_script();',
    );
    expect(nativeLib).toContain(
      '.initialization_script(title_script)',
    );
    expect(nativeLib).not.toContain('browser_focus_initialization_script');
    expect(nativeLib).not.toContain('focusNonce');
    expect(nativeLib).toContain('retire_browser_webview_for_navigation(&app, &label)?;');
    expect(nativeLib).toContain('install_browser_native_focus_callback(&webview, &label).await');
    expect(nativeFocus).toContain('emit_to("main", "browser:focus", payload)');
    expect(nativeFocus).toContain('emit_to("main", "browser:route", payload)');
    expect(nativeFocus).toContain('title: bounded_browser_focus_title(current_title)');
    expect(nativeFocus).toContain('DocumentTitle');
    expect(mainJs).toContain(
      'generation: generation, navigationToken: navigationToken',
    );
    expect(mainJs).toContain('listen("browser:route", handleBrowserRoute)');
    expect(mainJs).not.toContain('focusNonce');
    const destroyBrowserWebview = rustFunctionSource(nativeLib, 'destroy_browser_webview');
    expect(destroyBrowserWebview).toContain('BROWSER_NAVIGATION_WAITERS.lock().remove(&label);');
    expect(destroyBrowserWebview).toContain('retire_browser_focus_label(&label);');
    expect(destroyBrowserWebview).toContain('detach_browser_native_focus_callback(&webview);');
    expect(destroyBrowserWebview.indexOf('webview.close().map_err(|error| error.to_string())'))
      .toBeLessThan(destroyBrowserWebview.indexOf('retire_browser_focus_label(&label);'));
    expect(destroyBrowserWebview).toContain('close_browser_webview_transactionally(');
    expect(destroyBrowserWebview).toContain('app.state::<BrowserShortcutAuthorizations>().remove(&label);');

    const browserDestroy = rustFunctionSource(nativeLib, 'browser_destroy');
    expect(browserDestroy).toMatch(
      /^#\[tauri::command\]\nfn browser_destroy\(\n\s*webview: tauri::Webview,\n\s*app: AppHandle,\n\s*label: Option<String>,\n\) -> Result<\(\), String> \{\n\s*ensure_trusted_browser_caller\(webview\.label\(\)\)\?;\n\s*destroy_browser_webview\(&app, label\)\n\}$/s,
    );

    const browserDestroyMany = rustFunctionSource(nativeLib, 'browser_destroy_many');
    expect(nativeLib).toContain(
      '#[derive(Serialize)]\n#[serde(rename_all = "camelCase")]\nstruct BrowserDestroyFailure',
    );
    expect(nativeLib).toContain('struct BrowserDestroyManyOutcome');
    expect(nativeLib).toContain('destroyed: Vec<String>');
    expect(nativeLib).toContain('failures: Vec<BrowserDestroyFailure>');
    expect(browserDestroyMany).toMatch(
      /^#\[tauri::command\]\nfn browser_destroy_many\(\n\s*webview: tauri::Webview,\n\s*app: AppHandle,\n\s*labels: Vec<String>,\n\) -> Result<BrowserDestroyManyOutcome, String> \{\n\s*ensure_trusted_browser_caller\(webview\.label\(\)\)\?;/s,
    );
    expect(browserDestroyMany).toContain('for label in labels {');
    expect(browserDestroyMany).toContain(
      'match destroy_browser_webview(&app, Some(label.clone())) {',
    );
    expect(browserDestroyMany).toContain('Ok(()) => outcome.destroyed.push(label)');
    expect(browserDestroyMany).toContain(
      '.push(BrowserDestroyFailure { label, error })',
    );
    expect(browserDestroyMany).not.toContain(
      'destroy_browser_webview(&app, Some(label.clone()))?;',
    );
    expect(browserDestroyMany).toContain('Ok(outcome)');

    const handlers = tauriHandlerNames(nativeLib);
    const first = handlers.indexOf('browser_hide_all_except');
    const last = handlers.indexOf('browser_reload');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(last).toBeGreaterThan(first);
    expect(
      handlers.slice(first, last + 1),
    ).toEqual([
      'browser_hide_all_except',
      'browser_destroy',
      'browser_destroy_many',
      'browser_current_url',
      'browser_adopt_document',
      'browser_reload',
    ]    );

    expect(mainJs).toContain('var browserTabLifecycleStates = new WeakMap();');
    expect(mainJs).toContain('var browserPaneLifecycleStates = new WeakMap();');
    const navigationCurrent = functionSource(mainJs, 'browserNavigationIsCurrent');
    expect(navigationCurrent).toContain(
      'browserTabLifecycle(context.tab).generation !== context.generation',
    );
    expect(navigationCurrent).toContain(
      'context.browser.tabs.indexOf(context.tab) === -1',
    );
    expect(navigationCurrent).toContain(
      'findThread(context.pane.id) !== context.pane',
    );
    expect(navigationCurrent).toContain(
      'findBrowserPane(context.project.id, context.worktreePath) === context.pane',
    );
    const discardObsoleteNavigation = functionSource(
      mainJs,
      'discardObsoleteBrowserNavigation',
    );
    expect(discardObsoleteNavigation).toContain(
      'await invoke("browser_destroy", { label: context.label })',
    );
    expect(discardObsoleteNavigation).toContain(
      'context.tab.created = viewIsDead ? false : context.previousCreated',
    );
    expect(discardObsoleteNavigation).toContain(
      'context.tab.title = context.previousTitle',
    );
    expect(discardObsoleteNavigation).toContain(
      'context.tab.history = context.previousHistory.slice()',
    );
  });
});
