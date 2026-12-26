import { describe, it, expect } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
} from './harness.js';

describe('terminal project browser links', () => {
  const thread = {
    id: 'agent-a',
    projectId: 'project-a',
    worktreePath: '/repo-a/.worktrees/agent-a',
  };

  it('routes a left-clicked terminal URL with the owning thread context', async () => {
    const calls: unknown[] = [];
    const openTerminalLink = compileFunction<
      (
        source: typeof thread,
        url: string,
        event?: { button?: number; type?: string },
      ) => Promise<boolean>
    >(functionSource(mainJs, 'openTerminalLink'), {
      normaliseUrl: (value: string) => value,
      openUrl: async () => {
        throw new Error('system browser should not open');
      },
      navigateProjectBrowserLink: async (source: unknown, url: string) => {
        calls.push([source, url]);
        return true;
      },
      navigateBrowser: async () => false,
    });

    await expect(
      Promise.resolve(
        openTerminalLink(thread, 'https://example.test/docs', { button: 0 }),
      ),
    ).resolves.toBe(true);
    expect(calls).toEqual([[thread, 'https://example.test/docs']]);
  });

  it.each([
    ['right click', { button: 2 }],
    ['context menu', { type: 'contextmenu' }],
  ] as const)('preserves explicit external open for %s', async (_label, event) => {
    const external: string[] = [];
    const openTerminalLink = compileFunction<
      (
        source: typeof thread,
        url: string,
        event?: { button?: number; type?: string },
      ) => Promise<boolean>
    >(functionSource(mainJs, 'openTerminalLink'), {
      normaliseUrl: (value: string) => value,
      openUrl: async (url: string) => {
        external.push(url);
      },
      navigateProjectBrowserLink: async () => {
        throw new Error('project browser should not navigate');
      },
      navigateBrowser: async () => false,
    });

    await expect(
      Promise.resolve(openTerminalLink(thread, 'https://example.test', event)),
    ).resolves.toBe(true);
    expect(external).toEqual(['https://example.test']);
  });

  it('returns false for an invalid terminal URL', async () => {
    const openTerminalLink = compileFunction<
      (source: typeof thread, url: string) => Promise<boolean>
    >(functionSource(mainJs, 'openTerminalLink'), {
      normaliseUrl: () => '',
      openUrl: async () => {
        throw new Error('invalid URL should not open externally');
      },
      navigateProjectBrowserLink: async () => {
        throw new Error('invalid URL should not navigate');
      },
      navigateBrowser: async () => false,
    });

    await expect(
      Promise.resolve(openTerminalLink(thread, 'not a URL')),
    ).resolves.toBe(false);
  });

  it.each([
    ['CLI', 'psyche'],
    ['agent', 'agent-copilot'],
  ])('catches %s terminal link navigation rejection', async (_label, kind) => {
    const source = { ...thread, kind };
    const statuses: Array<[string, string]> = [];
    const link = compileFunction<
      (
        linkSource: typeof source,
        url: string,
        x: number,
        y: number,
      ) => { activate: (event: { button: number }) => void }
    >(functionSource(mainJs, 'createTerminalLink'), {
      openTerminalLink: async (linkSource: unknown, url: string, event: unknown) => {
        expect([linkSource, url, event]).toEqual([
          source,
          'https://example.test/docs',
          { button: 0 },
        ]);
        throw new Error('ipc\tdisconnected\n' + 'x'.repeat(400));
      },
      boundedBrowserError: compileFunction<
        (error: unknown) => string
      >(
        functionSource(mainJs, 'boundedBrowserError'),
        {},
      ),
      setStatus: (message: string, level: string) => {
        statuses.push([message, level]);
      },
    })(source, 'https://example.test/docs', 4, 7);

    link.activate({ button: 0 });
    await Promise.resolve();
    await Promise.resolve();

    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.[0]).toMatch(/^link open failed: ipc disconnected x+\.\.\.$/);
    expect(statuses[0]?.[0]).not.toMatch(/[\r\n\t\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(statuses[0]?.[0].length).toBeLessThanOrEqual('link open failed: '.length + 240);
    expect(statuses[0]?.[1]).toBe('error');
  });

  it('threads pane context through provider and context-menu URL paths', async () => {
    const calls: unknown[] = [];
    type LinkProvider = {
      provideLinks: (y: number, callback: (links: unknown[]) => void) => void;
    };
    const captured: {
      provider?: LinkProvider;
      contextMenuHandler?: (event: Record<string, unknown>) => void;
    } = {};
    let providerDisposed = false;
    let listenerRemoved = false;
    const term = {
      registerLinkProvider(value: LinkProvider) {
        captured.provider = value;
        return {
          dispose() {
            providerDisposed = true;
          },
        };
      },
    };
    const container = {
      addEventListener(
        type: string,
        handler: (event: Record<string, unknown>) => void,
        capture: boolean,
      ) {
        expect([type, capture]).toEqual(['contextmenu', true]);
        captured.contextMenuHandler = handler;
      },
      removeEventListener(
        type: string,
        handler: (event: Record<string, unknown>) => void,
        capture: boolean,
      ) {
        listenerRemoved = (
          type === 'contextmenu' &&
          handler === captured.contextMenuHandler &&
          capture === true
        );
      },
    };
    const registerTerminalLinkHandling = compileFunction<
      (
        source: typeof thread,
        terminal: typeof term,
        host: typeof container,
      ) => { dispose: () => void }
    >(functionSource(mainJs, 'registerTerminalLinkHandling'), {
      terminalLineText: () => 'Open https://example.test',
      terminalLinksForLine: (source: unknown, text: string, y: number) => {
        calls.push(['provide', source, text, y]);
        return [];
      },
      terminalUrlAtEvent: (source: unknown, terminal: unknown, event: unknown) => {
        calls.push(['extract', source, terminal, event]);
        return 'https://example.test';
      },
      openTerminalLink: (source: unknown, url: string, event: unknown) => {
        calls.push(['open', source, url, event]);
        return Promise.resolve(true);
      },
      setStatus: () => {},
    });

    const registration = registerTerminalLinkHandling(thread, term, container);
    captured.provider?.provideLinks(7, () => {});
    const contextEvent = {
      type: 'contextmenu',
      preventDefault() {},
      stopPropagation() {},
    };
    captured.contextMenuHandler?.(contextEvent);
    await Promise.resolve();

    expect(calls).toEqual([
      ['provide', thread, 'Open https://example.test', 7],
      ['extract', thread, term, contextEvent],
      ['open', thread, 'https://example.test', contextEvent],
    ]);

    registration.dispose();
    expect(providerDisposed).toBe(true);
    expect(listenerRemoved).toBe(true);

    const linksSource = functionSource(mainJs, 'terminalLinksForLine');
    const eventSource = functionSource(mainJs, 'terminalUrlAtEvent');
    const mountSource = functionSource(mainJs, 'mountTerminal');

    expect(linksSource).toContain('createTerminalLink(thread, url, match.index + 1, y)');
    expect(eventSource).toContain(
      'terminalLinksForLine(thread, terminalLineText(term, y), y)',
    );
    expect(mountSource).toMatch(
      /registerLinks:\s*function \(term, container\) \{\s*return registerTerminalLinkHandling\(thread, term, container\);\s*\}/,
    );
  });

  it('separates active browser navigation from explicit project context navigation', () => {
    expect(mainJs).toContain('async function navigateBrowserForContext(rawUrl, context)');
    expect(functionSource(mainJs, 'navigateBrowser')).toContain(
      'return navigateBrowserForContext(normalised, {',
    );
    expect(functionSource(mainJs, 'browserNavigationIsCurrent')).toContain(
      'context.activeTabReuse && context.browser.activeTabId !== context.tab.id',
    );
    expect(mainJs).toContain(
      'navigateBrowser(tab.history[index], { tabId: tab.id, fromHistory: true, historyIndex: index })',
    );
  });
});

describe('agent browser action lifecycle', () => {
  it('serializes exact lifecycle actions and never falls back to the active tab', () => {
    const source = functionSource(mainJs, 'runBrowserLifecycleOperation');
    expect(source).toContain('pair.tab.id');
    expect(source).toContain('navigateBrowser');
    expect(source).toContain('closeBrowserTab(pair.project, pair.tab.id)');
    expect(source).not.toContain('currentBrowserTab');
    expect(source).not.toContain('browser_destroy');
  });

  it('preflights native-only mutations before page dispatch', () => {
    const source = functionSource(mainJs, 'browserProviderOperationPreflight');
    expect(source).toContain('upload');
    expect(source).toContain('download');
    expect(source).toContain('permission_response');
    expect(source).toContain('backend_unavailable');
  });

  it('sends only semantic action data and snapshot identity to page automation', () => {
    const source = functionSource(mainJs, 'browserAutomationDispatchScript');
    expect(source).toContain('snapshotId');
    expect(source).toContain('operation.action');
    expect(source).not.toContain('selector');
    expect(source).not.toContain('coordinates');
  });

  it('correlates canonical snapshot ids to the exact raw page snapshot', () => {
    const source = functionSource(mainJs, 'resolveBrowserAutomationSnapshotId');
    expect(source).toContain('effect.tabId');
    expect(source).toContain('effect.generation');
    expect(source).toContain('snapshot_missing');
    expect(source).not.toContain('activeTab');
  });

  it.each(['navigate', 'reload', 'back', 'forward', 'close'])('marks %s failures after dispatch ambiguous', async (kind) => {
    const project = { id: 'project' };
    const tab = { id: 'tab', url: 'https://b.test', title: 'B', history: ['https://a.test', 'https://b.test', 'https://c.test'], historyIndex: 1 };
    const ambiguous = Function(`return (${functionSource(mainJs, 'ambiguousBrowserLifecycle')});`)();
    const run = compileFunction<
      (pair: Record<string, unknown>, effect: Record<string, unknown>) => Promise<unknown>
    >(functionSource(mainJs, 'runBrowserLifecycleOperation'), {
      state: { activeProjectId: 'project' },
      activeProject: () => project,
      activeWorkspaceRoot: () => '/repo',
      navigateBrowser: async () => { throw new Error('transport dropped'); },
      browserTabLifecycle: () => ({ navigationTail: null }),
      closeBrowserTab: async () => { throw new Error('transport dropped'); },
      invoke: async () => ({}),
      ambiguousBrowserLifecycle: ambiguous,
    });
    await expect(run({ project, worktreePath: '/repo', tab }, { operation: { action: { kind, url: 'https://new.test' } } }))
      .rejects.toMatchObject({ code: 'effect_unknown', ambiguous: true });
  });

  it('allows the exact focused context and rejects a later project switch', async () => {
    const projectA = { id: 'project-a' };
    const projectB = { id: 'project-b' };
    const state = { activeProjectId: projectA.id };
    let active = projectA;
    let navigations = 0;
    const run = compileFunction<
      (pair: Record<string, unknown>, effect: Record<string, unknown>) => Promise<unknown>
    >(functionSource(mainJs, 'runBrowserLifecycleOperation'), {
      state,
      activeProject: () => active,
      activeWorkspaceRoot: () => '/repo-b',
      navigateBrowser: async () => {
        navigations += 1;
        return true;
      },
      browserTabLifecycle: () => ({ navigationTail: null }),
      closeBrowserTab: async () => true,
      invoke: async () => ({}),
      ambiguousBrowserLifecycle: Function(
        `return (${functionSource(mainJs, 'ambiguousBrowserLifecycle')});`,
      )(),
    });
    const pair = {
      project: projectB,
      worktreePath: '/repo-b',
      tab: { id: 'tab-b', url: 'https://old.test', title: 'Old' },
    };
    const effect = {
      operation: { action: { kind: 'navigate', url: 'https://new.test' } },
    };

    active = projectB;
    state.activeProjectId = projectB.id;
    await expect(run(pair, effect)).resolves.toEqual({
      url: 'https://old.test',
      title: 'Browser (old.test)',
    });
    expect(navigations).toBe(1);

    active = projectA;
    state.activeProjectId = projectA.id;
    await expect(run(pair, effect)).rejects.toMatchObject({
      code: 'backend_unavailable',
    });
    expect(navigations).toBe(1);
  });
});
