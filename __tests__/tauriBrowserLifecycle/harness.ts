import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDesktopCommandSurface } from '../support/desktopCompositionRoot.js';

const repoRoot = process.cwd();
const webRoot = join(repoRoot, 'native/desktop/psyche-build-tauri');
export const mainJs = readFileSync(join(webRoot, 'web/main.js'), 'utf8');
export const nativeLib = readDesktopCommandSurface();
export const nativeFocus = readFileSync(join(webRoot, 'src-tauri/src/browser_focus.rs'), 'utf8');

const { browserNavigation } = await import(
  new URL('../../native/desktop/psyche-build-tauri/web/panes/pane-entry.js', import.meta.url).href
);
const {
  browserUrlsMatch, browserUrlsShareOrigin, browserNativeUrl, recordBrowserHistoryUrl,
  normaliseBrowserEventTitle,
} = browserNavigation;

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function functionSource(source: string, name: string) {
  const match = new RegExp(
    `(?:async\\s+)?function\\s+${escapeRegExp(name)}\\s*\\(`
  ).exec(source);
  if (!match || match.index === undefined) throw new Error(`missing function ${name}`);

  const bodyStart = source.indexOf('{', match.index + match[0].length);
  if (bodyStart === -1) throw new Error(`missing body for ${name}`);

  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let lineComment = false;
  let blockComment = false;

  for (let index = bodyStart; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') depth += 1;
    if (character === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(match.index, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

export function rustFunctionSource(source: string, name: string) {
  const match = new RegExp(
    `(?:#\\[tauri::command\\]\\s*)*(?:pub\\s+)?fn\\s+${escapeRegExp(name)}\\s*\\(`
  ).exec(source);
  if (!match || match.index === undefined) throw new Error(`missing function ${name}`);

  const bodyStart = source.indexOf('{', match.index + match[0].length);
  if (bodyStart === -1) throw new Error(`missing body for ${name}`);

  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let lineComment = false;
  let blockComment = false;

  for (let index = bodyStart; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') depth += 1;
    if (character === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(match.index, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

export function compileFunction<T extends (...args: never[]) => unknown>(
  source: string,
  dependencies: Record<string, unknown>,
) {
  const completeDependencies = {
    ...browserNavigation,
    state: { env: {} },
    browserCreationFlights: new Map(),
    invalidateBrowserAutomation: async () => true,
    removeBrowserControlResource: async () => true,
    publishBrowserControlResource: async () => true,
    installBrowserAutomationForPair: async () => true,
    browserReplacementInProgress: () => null,
    reclaimBrowserDocument: () => {},
    browserTabHasView: (tab: { created?: boolean } | null) => tab?.created === true,
    browserControlTitle: (url: string) => `Browser (${new URL(url).hostname})`,
    PsycheControl: { browserAutomationSource: () => 'trusted-automation-source' },
    browserTabForNativeLabel: () => null,
    ...dependencies,
  } as Record<string, unknown>;
  if (
    source.startsWith('async function navigateProjectBrowserLink(') &&
    typeof completeDependencies.normaliseUrl !== 'function'
  ) {
    completeDependencies.normaliseUrl = compileFunction(
      functionSource(mainJs, 'normaliseUrl'),
      completeDependencies,
    );
  }
  if (
    source.startsWith('async function navigateBrowser(') &&
    typeof completeDependencies.navigateBrowserForContext !== 'function'
  ) {
    completeDependencies.navigateBrowserForContext = compileFunction(
      functionSource(mainJs, 'navigateBrowserForContext'),
      completeDependencies,
    );
  }
  if (
    (
      source.startsWith('async function navigateBrowserForContext(') ||
      source.startsWith('async function runBrowserLifecycleOperation(')
    ) &&
    typeof completeDependencies.browserProjectContextIsCurrent !== 'function'
  ) {
    completeDependencies.browserProjectContextIsCurrent = compileFunction(
      functionSource(mainJs, 'browserProjectContextIsCurrent'),
      completeDependencies,
    );
  }
  const names = Object.keys(completeDependencies);
  const values = Object.values(completeDependencies);
  return Function(...names, `"use strict"; return (${source});`)(...values) as T;
}

export type BrowserNavigationTab = {
  id: string;
  url: string;
  created: boolean;
  loading: boolean;
  title: string;
  history: string[];
  historyIndex: number;
};

type BrowserTabFixture = {
  id: string;
  created: boolean;
};

export type BrowserProjectFixture = {
  browsersByWorktree: Record<string, {
    activeTabId: string;
    tabs: BrowserTabFixture[];
  }>;
};

export type IdentifiedBrowserProjectFixture = BrowserProjectFixture & {
  id: string;
};

export type DormantBrowserTabFixture = {
  id: string;
  url: string;
  created: boolean;
  history: string[];
  historyIndex: number;
};

export type ActiveDormantBrowserTabFixture = {
  id: string;
  created: boolean;
  url: string;
};

export type BrowserPaneThreadFixture = {
  id: string;
  kind: string;
  projectId: string;
  worktreePath: string;
  hidden?: boolean;
};

export type PersistedBrowserTabFixture = BrowserNavigationTab & {
  loading: boolean;
};

export function browserLifecycleHarness() {
  const tabStates = new WeakMap<object, {
    closing: boolean;
    generation: number;
    invalidationGeneration: number;
    navigationTail: Promise<void> | null;
    operationGeneration: number;
    pendingOperation: {
      id: number;
      promise: Promise<void>;
    } | null;
    activationOperation: Promise<boolean> | null;
    cleanupGeneration: number;
    cleanupOperation: {
      id: number;
      promise: Promise<void>;
    } | null;
    nativeLabel: string | null;
    pendingGeneration: number;
    pendingUrl: string | null;
    pendingNavigationToken: string | null;
    pendingTitle: string | null;
    pendingTitleUrl: string | null;
    pendingTitleGeneration: number;
    pendingTitleNavigationToken: string | null;
    liveGeneration: number;
    controlGeneration: number;
    confirmedAbsentControlGeneration: number;
    liveUrl: string | null;
    liveNavigationToken: string | null;
    eventUrl: string | null;
    viewLive: boolean;
    navigationSnapshot: {
      url: string;
      title: string;
      history: string[];
      historyIndex: number;
    } | null;
  }>();
  const paneStates = new WeakMap<object, { tearingDown: boolean }>();
  const browserTabLifecycle = (tab: object | null) => {
    if (!tab) {
      return {
        closing: false,
        generation: 0,
        invalidationGeneration: 0,
        navigationTail: null,
        operationGeneration: 0,
        pendingOperation: null,
        activationOperation: null,
        cleanupGeneration: 0,
        cleanupOperation: null,
        nativeLabel: null,
        pendingGeneration: 0,
        pendingUrl: null,
        pendingNavigationToken: null,
        pendingTitle: null,
        pendingTitleUrl: null,
        pendingTitleGeneration: 0,
        pendingTitleNavigationToken: null,
        liveGeneration: 0,
        controlGeneration: 0,
        confirmedAbsentControlGeneration: 0,
        liveUrl: null,
        liveNavigationToken: null,
        eventUrl: null,
        viewLive: false,
        navigationSnapshot: null,
      };
    }
    let lifecycle = tabStates.get(tab);
    if (!lifecycle) {
      lifecycle = {
        closing: false,
        generation: 0,
        invalidationGeneration: 0,
        navigationTail: null,
        operationGeneration: 0,
        pendingOperation: null,
        activationOperation: null,
        cleanupGeneration: 0,
        cleanupOperation: null,
        nativeLabel: null,
        pendingGeneration: 0,
        pendingUrl: null,
        pendingNavigationToken: null,
        pendingTitle: null,
        pendingTitleUrl: null,
        pendingTitleGeneration: 0,
        pendingTitleNavigationToken: null,
        liveGeneration: 0,
        controlGeneration: 0,
        confirmedAbsentControlGeneration: 0,
        liveUrl: null,
        liveNavigationToken: null,
        eventUrl: null,
        viewLive: (tab as { created?: boolean }).created === true,
        navigationSnapshot: null,
      };
      tabStates.set(tab, lifecycle);
    }
    return lifecycle;
  };
  const browserPaneLifecycle = (pane: object | null) => {
    if (!pane) return { tearingDown: false };
    let lifecycle = paneStates.get(pane);
    if (!lifecycle) {
      lifecycle = { tearingDown: false };
      paneStates.set(pane, lifecycle);
    }
    return lifecycle;
  };
  return {
    browserTabLifecycle,
    browserPaneLifecycle,
    browserTabIsClosing: (tab: object | null) => !!tab && browserTabLifecycle(tab).closing,
    browserPaneIsClosing: (pane: ({ closing?: boolean; closeStarted?: boolean } & object) | null) =>
      !!pane && (
        pane.closing === true ||
        pane.closeStarted === true ||
        browserPaneLifecycle(pane).tearingDown
      ),
    beginBrowserNavigation: (tab: object) => {
      const lifecycle = browserTabLifecycle(tab);
      lifecycle.generation += 1;
      return lifecycle.generation;
    },
    invalidateBrowserNavigation: (tab: object) => {
      const lifecycle = browserTabLifecycle(tab);
      lifecycle.generation += 1;
      lifecycle.invalidationGeneration += 1;
      lifecycle.pendingGeneration = 0;
      lifecycle.pendingUrl = null;
      lifecycle.pendingNavigationToken = null;
      lifecycle.pendingTitle = null;
      lifecycle.pendingTitleUrl = null;
      lifecycle.pendingTitleGeneration = 0;
      lifecycle.pendingTitleNavigationToken = null;
      lifecycle.eventUrl = null;
      lifecycle.navigationSnapshot = null;
      return lifecycle.generation;
    },
    boundedBrowserError: compileFunction<
      (error: unknown) => string
    >(functionSource(mainJs, 'boundedBrowserError'), {}),
  };
}

export function browserNavigationDependencies(
  project: { id: string },
  browser: { activeTabId: string; tabs: BrowserNavigationTab[] },
  tab: BrowserNavigationTab,
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>,
  lifecycle = browserLifecycleHarness(),
) {
  const pane = {
    id: 'web-pane',
    kind: 'web',
    projectId: project.id,
    worktreePath: '/workspace',
    closing: false,
    closeStarted: false,
  };
  return {
    ...lifecycle,
    state: { activeProjectId: project.id },
    activeProject: () => project,
    activeWorkspaceRoot: () => '/workspace',
    createBrowserPane: async () => pane,
    focusBrowserPaneForNavigation: async (
      _pane: typeof pane,
      options: { isCurrent: () => boolean },
    ) => options.isCurrent(),
    ensureBrowserModel: () => browser,
    currentBrowserTab: () => tab,
    createBrowserTab: (): BrowserNavigationTab | null => null,
    findBrowserPane: () => pane,
    findThread: () => pane,
    visibleBrowserBounds: () => ({ x: 1, y: 2, w: 3, h: 4 }),
    normaliseUrl: (url: string) => url,
    browserUrlsMatch,
    tabTitle: (url: string) => url,
    renderBrowserTabs: () => {},
    updateBrowserControls: () => {},
    browserLabelForTab: (value: typeof project, browserTab: BrowserNavigationTab) =>
      `${value.id}:${browserTab.id}`,
    invoke,
    previewEmpty: { hidden: false },
    syncUrlInput: () => {},
    syncProjectBrowser: () => {},
    syncBrowserBounds: () => {},
    scheduleBrowserBounds: () => {},
    saveWorkspaceSoon: () => {},
    nativeBrowserLabel: (label: string) => label,
    markBrowserTabLoaded: () => {},
    writeToActive: (_text: string) => {},
    setTimeout: (_callback: () => void) => 0,
    setStatus: (_message: string, _level: string) => {},
    boundedBrowserError: compileFunction<
      (error: unknown) => string
    >(functionSource(mainJs, 'boundedBrowserError'), {}),
    browserNavigationOwnsVisiblePane: (context: {
      tab: BrowserNavigationTab;
      browser: typeof browser;
    }) => context.browser.activeTabId === context.tab.id,
    browserNavigationIsCurrent: (context: {
      tab: BrowserNavigationTab;
      pane: typeof pane;
      browser: typeof browser;
      generation: number;
      activeTabReuse?: boolean;
    }) => (
      !lifecycle.browserTabIsClosing(context.tab) &&
      !lifecycle.browserPaneIsClosing(context.pane) &&
      lifecycle.browserTabLifecycle(context.tab).generation === context.generation &&
      context.browser.tabs.includes(context.tab) &&
      (!context.activeTabReuse || context.browser.activeTabId === context.tab.id)
    ),
    discardObsoleteBrowserNavigation: async (context: {
      tab: BrowserNavigationTab;
      browser: typeof browser;
      label: string;
      previousCreated: boolean;
      previousLoading: boolean;
      previousTitle: string;
      previousUrl: string;
      previousHistory: string[];
      previousHistoryIndex: number;
      ambiguousAfterDispatch?: boolean;
      preserveQueuedNavigation?: boolean;
    }) => {
      const state = lifecycle.browserTabLifecycle(context.tab);
      if (context.preserveQueuedNavigation) {
        state.generation += 1;
        state.pendingGeneration = 0;
        state.pendingUrl = null;
        state.pendingNavigationToken = null;
        state.pendingTitle = null;
        state.pendingTitleUrl = null;
        state.pendingTitleGeneration = 0;
        state.pendingTitleNavigationToken = null;
        state.eventUrl = null;
        state.navigationSnapshot = null;
      } else {
        lifecycle.invalidateBrowserNavigation(context.tab);
      }
      state.nativeLabel = null;
      state.liveGeneration = 0;
      state.controlGeneration = 0;
      state.liveUrl = null;
      state.liveNavigationToken = null;
      state.eventUrl = null;
      state.viewLive = false;
      await invoke('browser_destroy', { label: context.label });
      if (context.browser.tabs.includes(context.tab)) {
        context.tab.created = false;
        context.tab.loading = false;
        context.tab.title = context.previousTitle;
        context.tab.url = context.previousUrl;
        context.tab.history = context.previousHistory.slice();
        context.tab.historyIndex = context.previousHistoryIndex;
      }
      return true;
    },
  };
}

export function pendingSelectedTabLifecycleHarness() {
  let resolveNavigation!: () => void;
  let rejectNavigation!: (error: Error) => void;
  let resolveCleanup!: () => void;
  let signalCleanupStarted!: () => void;
  const cleanupStarted = new Promise<void>((resolve) => { signalCleanupStarted = resolve; });
  let deferCleanup = false;
  let destroyCalls = 0;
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
  const invoke = (command: string) => {
    calls.push(command);
    if (command === 'browser_navigate') {
      return new Promise<void>((resolve, reject) => {
        resolveNavigation = resolve;
        rejectNavigation = reject;
      });
    }
    if (command === 'browser_destroy') {
      destroyCalls += 1;
      if (deferCleanup && destroyCalls === 1) {
        signalCleanupStarted();
        return new Promise<void>((resolve) => { resolveCleanup = resolve; });
      }
    }
    return Promise.resolve();
  };
  const dependencies = browserNavigationDependencies(
    project,
    browser,
    tab,
    invoke,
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
  let restorations = 0;
  const activateBrowserTab = compileFunction<
    (value: typeof project, tabId: string) => Promise<boolean>
  >(functionSource(mainJs, 'activateBrowserTab'), {
    ...lifecycle,
    activeProject: () => project,
    activeWorkspaceRoot: () => '/workspace',
    ensureBrowserModel: () => browser,
    findBrowserPane: dependencies.findBrowserPane,
    markActiveSurface: () => {},
    renderBrowserTabs: () => {},
    syncProjectBrowser: () => {},
    saveWorkspaceSoon: () => {},
    restoreDormantBrowserTab: async (_value: typeof project, valueTab: BrowserNavigationTab) => {
      restorations += 1;
      valueTab.created = true;
      return true;
    },
  });
  const closeBrowserTab = compileFunction<
    (value: typeof project, tabId: string) => Promise<boolean>
  >(functionSource(mainJs, 'closeBrowserTab'), {
    ...lifecycle,
    activeProject: () => project,
    activeWorkspaceRoot: () => '/workspace',
    ensureBrowserModel: () => browser,
    invoke,
    browserLabelForTab: () => 'project-a:tab-a',
    setStatus: () => {},
    renderBrowserTabs: () => {},
    syncProjectBrowser: () => {},
    saveWorkspaceSoon: () => {},
    restoreDormantBrowserTab: async () => false,
  });
  return {
    project,
    tab,
    successor,
    browser,
    lifecycle,
    calls,
    navigateBrowser,
    activateBrowserTab,
    closeBrowserTab,
    cleanupStarted,
    resolveNavigation: () => resolveNavigation(),
    rejectNavigation: () => rejectNavigation(new Error('navigation failed')),
    deferCleanup: () => { deferCleanup = true; },
    resolveCleanup: () => resolveCleanup(),
    restorationCount: () => restorations,
  };
}

export function browserNativeEventHandlers(options: {
  lifecycle: ReturnType<typeof browserLifecycleHarness>;
  project: { id: string; root?: string; browsersByWorktree?: Record<string, unknown> };
  worktreePath: string;
  browser: { activeTabId: string; tabs: BrowserNavigationTab[] };
  tab: BrowserNavigationTab;
  pane: BrowserPaneThreadFixture | null;
  state?: { activeProjectId: string; activeThreadId: string | null };
  calls?: string[];
  nativeLabel?: string;
  publishBrowserControlResource?: (pair: {
    project: { id: string; root?: string; browsersByWorktree?: Record<string, unknown> };
    worktreePath: string;
    browser: { activeTabId: string; tabs: BrowserNavigationTab[] };
    tab: BrowserNavigationTab;
  }) => Promise<boolean>;
}) {
  const {
    lifecycle,
    project,
    worktreePath,
    browser,
    tab,
  } = options;
  const state = options.state ?? {
    activeProjectId: project.id,
    activeThreadId: 'terminal-pane',
  };
  const calls = options.calls ?? [];
  const nativeLabel = options.nativeLabel ?? 'native-tab-a';
  const publishBrowserControlResource = options.publishBrowserControlResource
    ?? (async () => { calls.push('publish'); return true; });
  let pane = options.pane;
  const browserNativeEventContext = compileFunction<
    (nativeLabel: string, url: string) => {
      project: typeof project;
      worktreePath: string;
      browser: typeof browser;
      tab: typeof tab;
    } | null
  >(functionSource(mainJs, 'browserNativeEventContext'), {
    browserTabForNativeLabel: (label: string) => label === nativeLabel
      ? { project, worktreePath, browser, tab }
      : null,
    browserTabLifecycle: lifecycle.browserTabLifecycle,
    browserTabIsClosing: lifecycle.browserTabIsClosing,
    browserPaneIsClosing: lifecycle.browserPaneIsClosing,
    findProject: (projectId: string) => projectId === project.id ? project : null,
    findBrowserPane: () => pane,
    findThread: (threadId: string) => pane?.id === threadId ? pane : null,
    browserUrlsMatch,
  });
  const browserNativeDocumentReplacementContext = compileFunction<
    (label: string, url: string, phase?: string) => {
      pair: {
        project: typeof project;
        worktreePath: string;
        browser: typeof browser;
        tab: typeof tab;
      };
      url: string;
    } | null
  >(functionSource(mainJs, 'browserNativeDocumentReplacementContext'), {
    browserNativeUrl,
    browserNativeEventContext,
    browserTabLifecycle: lifecycle.browserTabLifecycle,
    browserUrlsMatch,
  });
  const rotateBrowserAuthorityForNativeReplacement = async (
    pair: { tab: BrowserNavigationTab },
    url: string,
  ) => {
    calls.push(`rotate:${url}`);
    const tabLifecycle = lifecycle.browserTabLifecycle(pair.tab);
    tabLifecycle.generation += 1;
    tabLifecycle.controlGeneration = 0;
    tabLifecycle.liveGeneration = 0;
    tabLifecycle.liveNavigationToken = null;
    tabLifecycle.eventUrl = null;
    return true;
  };
  const markBrowserTabLoaded = compileFunction<
    (nativeLabel: string, url: string, title: string) => boolean
  >(functionSource(mainJs, 'markBrowserTabLoaded'), {
    browserUrlsMatch,
    browserNativeEventContext,
    browserTabLifecycle: lifecycle.browserTabLifecycle,
    normaliseBrowserEventTitle,
    state,
    activeWorkspaceRoot: () => worktreePath,
    renderBrowserTabs: () => calls.push('render'),
    syncUrlInput: () => calls.push('url'),
    saveWorkspaceSoon: () => calls.push('save'),
    tabTitle: (url: string) => `title:${url}`,
  });
  const handleBrowserPageLoad = compileFunction<
    (event: { payload: { label: string; url: string; phase: string; navigationToken?: string | null } }) => boolean
  >(functionSource(mainJs, 'handleBrowserPageLoad'), {
    browserNativeEventContext,
    markBrowserTabLoaded,
    state,
    activeWorkspaceRoot: () => worktreePath,
    renderBrowserTabs: () => calls.push('render'),
    updateBrowserControls: () => calls.push('controls'),
    browserNativeDocumentReplacementContext,
    rotateBrowserAuthorityForNativeReplacement,
  });
  const handleBrowserTitle = compileFunction<
    (event: {
      payload: {
        label: string;
        url: string;
        title: string;
        generation?: number;
        navigationToken?: string;
      };
    }) => boolean
  >(functionSource(mainJs, 'handleBrowserTitle'), {
    browserTitleEventContext: compileFunction(
      functionSource(mainJs, 'browserTitleEventContext'),
      {
        browserNativeUrl,
        browserNativeEventContext,
        browserTabLifecycle: lifecycle.browserTabLifecycle,
        browserUrlsMatch,
      },
    ),
    state,
    activeWorkspaceRoot: () => worktreePath,
    renderBrowserTabs: () => calls.push('render'),
    saveWorkspaceSoon: () => calls.push('save'),
  });
  const browserDocumentEventContext = compileFunction<
    (payload: {
      label: string;
      url?: string;
      title?: string;
      generation?: number;
      navigationToken?: string;
    }) => {
      pair: {
        project: typeof project;
        worktreePath: string;
        browser: typeof browser;
        tab: typeof tab;
      };
      pane: BrowserPaneThreadFixture;
      liveUrl: string | null;
      replacementUrl: string | null;
      title: string | null;
    } | null
  >(
    functionSource(
      mainJs,
      mainJs.includes('function browserDocumentEventContext(')
        ? 'browserDocumentEventContext'
        : 'browserFocusEventContext',
    ),
    {
      browserNativeEventContext,
      browserTabLifecycle: lifecycle.browserTabLifecycle,
      findBrowserPane: () => pane,
      findThread: (threadId: string) => pane?.id === threadId ? pane : null,
      normaliseBrowserEventTitle,
      browserUrlsMatch,
      browserUrlsShareOrigin,
      browserNativeUrl,
    },
  );
  const browserFocusEventContext = mainJs.includes('function browserFocusEventContext(')
    ? compileFunction<
      (payload: {
        label: string;
        url?: string;
        title?: string;
        generation?: number;
        navigationToken?: string;
      }) => {
        pair: {
          project: typeof project;
          worktreePath: string;
          browser: typeof browser;
          tab: typeof tab;
        };
        pane: BrowserPaneThreadFixture;
        liveUrl: string | null;
        replacementUrl: string | null;
        title: string | null;
      } | null
    >(functionSource(mainJs, 'browserFocusEventContext'), {
      browserDocumentEventContext,
      state,
      activeWorkspaceRoot: () => worktreePath,
      browserPaneIsClosing: lifecycle.browserPaneIsClosing,
    })
    : browserDocumentEventContext;
  const adoptBrowserDocumentEvent = mainJs.includes('function adoptBrowserDocumentEvent(')
    ? compileFunction<
      (context: {
        pair: {
          project: typeof project;
          worktreePath: string;
          browser: typeof browser;
          tab: typeof tab;
        };
        pane: BrowserPaneThreadFixture;
        liveUrl: string | null;
        replacementUrl: string | null;
        title: string | null;
      }) => boolean | Promise<boolean>
    >(functionSource(mainJs, 'adoptBrowserDocumentEvent'), {
      browserTabLifecycle: lifecycle.browserTabLifecycle,
      recordBrowserHistoryUrl,
      state,
      activeWorkspaceRoot: () => worktreePath,
      renderBrowserTabs: () => calls.push('render'),
      syncUrlInput: () => calls.push('sync-url'),
      saveWorkspaceSoon: () => calls.push('save'),
      tabTitle: (url: string) => `title:${url}`,
    })
    : null;
  const handleBrowserFocus = compileFunction<
    (event: {
      payload: {
        label: string;
        url?: string;
        title?: string;
        generation?: number;
        navigationToken?: string;
      };
    }) => boolean
  >(functionSource(mainJs, 'handleBrowserFocus'), {
    browserDocumentEventContext,
    browserFocusEventContext,
    adoptBrowserDocumentEvent,
    markActiveSurface: (surface: string) => calls.push(`surface:${surface}`),
    setComposerOpen: () => {},
    state,
    focusThread: (threadId: string) => calls.push(`focus:${threadId}`),
    publishBrowserControlResource,
    browserTabLifecycle: lifecycle.browserTabLifecycle,
    beginBrowserNavigation: lifecycle.beginBrowserNavigation,
    recordBrowserHistoryUrl,
    renderBrowserTabs: () => calls.push('render'),
    syncUrlInput: () => calls.push('sync-url'),
    saveWorkspaceSoon: () => calls.push('save'),
    tabTitle: (url: string) => `title:${url}`,
    rotateBrowserAuthorityForNativeReplacement,
  });
  const handleBrowserRoute = mainJs.includes('function handleBrowserRoute(')
    ? compileFunction<
      (event: {
        payload: {
          label: string;
          url?: string;
          title?: string;
          generation?: number;
          navigationToken?: string;
        };
      }) => boolean
    >(functionSource(mainJs, 'handleBrowserRoute'), {
      browserDocumentEventContext,
      adoptBrowserDocumentEvent,
      publishBrowserControlResource,
      rotateBrowserAuthorityForNativeReplacement,
    })
    : handleBrowserFocus;
  return {
    calls,
    handleBrowserFocus,
    handleBrowserRoute,
    handleBrowserPageLoad,
    handleBrowserTitle,
    setPane(nextPane: BrowserPaneThreadFixture | null) {
      pane = nextPane;
    },
  };
}

export function browserFocusFixture() {
  const lifecycle = browserLifecycleHarness();
  const project = {
    id: 'project-a',
    root: '/project-a',
    browsersByWorktree: {} as Record<string, unknown>,
  };
  const tab: BrowserNavigationTab = {
    id: 'tab-a',
    url: 'https://current.example',
    created: true,
    loading: false,
    title: 'Current title',
    history: ['https://current.example'],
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
  const state = {
    activeProjectId: project.id,
    activeThreadId: 'terminal-pane' as string | null,
  };
  Object.assign(lifecycle.browserTabLifecycle(tab), {
    generation: 3,
    nativeLabel: 'native-tab-a',
    liveGeneration: 3,
    liveUrl: tab.url,
    liveNavigationToken: 'current-token',
    eventUrl: tab.url,
    viewLive: true,
  });
  const handlers = browserNativeEventHandlers({
    lifecycle,
    project,
    worktreePath: '/workspace',
    browser,
    tab,
    pane,
    state,
  });
  return { lifecycle, project, tab, browser, pane, state, handlers };
}

export function tauriHandlerNames(source: string) {
  const match = /tauri::generate_handler!\[(?<body>[\s\S]*?)\];/.exec(source);
  if (!match?.groups?.body) throw new Error('missing tauri handler list');

  return match.groups.body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('//'))
    .map((line) => line.replace(/,$/, ''));
}
