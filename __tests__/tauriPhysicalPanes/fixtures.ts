import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { withFilesScopeSelectionHelper } from '../tauriMainHarness';

const repoRoot = process.cwd();
export const mainJs = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/main.js'),
  'utf8',
);
export const stylesCss = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/styles.css'),
  'utf8',
);
export const PsychePanes = await import(pathToFileURL(join(
  repoRoot,
  'native/desktop/psyche-build-tauri/web/panes/pane-tree.mjs',
)).href);

export function functionSource(name: string) {
  const asyncStart = mainJs.indexOf(`async function ${name}(`);
  const syncStart = mainJs.indexOf(`function ${name}(`);
  const start = asyncStart === -1 ? syncStart : asyncStart;
  if (start === -1) throw new Error(`missing function ${name}`);
  const bodyStart = mainJs.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}') depth -= 1;
    if (depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

export function renderPaneWorkspaceCalls(name: string) {
  return (functionSource(name).match(/renderPaneWorkspace\([^;]*\);/g) || [])
    .map((call) => call.replace(/\s+/g, ' '));
}

export function cssDeclarations(selector: string) {
  const source = stylesCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const normalizedSelector = selector.replace(/\s+/g, ' ').trim();
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  const declarations = new Map<string, string>();
  let found = false;
  for (const match of source.matchAll(rulePattern)) {
    if (match[1].replace(/\s+/g, ' ').trim() !== normalizedSelector) continue;
    found = true;
    for (const declaration of match[2].split(';').map((item) => item.trim()).filter(Boolean)) {
      const separator = declaration.indexOf(':');
      declarations.set(
        declaration.slice(0, separator).trim(),
        declaration.slice(separator + 1).replace(/\s+/g, ' ').trim(),
      );
    }
  }
  if (found) return declarations;
  throw new Error(`missing CSS rule ${selector}`);
}

export function compileFunction<T extends (...args: never[]) => unknown>(
  source: string,
  dependencies: Record<string, unknown>,
) {
  const invoke = dependencies.invoke as
    | ((command: string, args: Record<string, unknown>) => Promise<unknown>)
    | undefined;
  const resolvedDependencies = {
    createThreadPtyIoQueue: () => ({
      closed: false,
      inputTail: Promise.resolve(),
      pendingInputBytes: 0,
      pendingInputWrites: 0,
      pendingResize: null,
      resizeFlight: null,
    }),
    saveWorkspaceSoon: () => undefined,
    saveWorkspaceNow: async () => true,
    scheduleBrowserBounds: () => undefined,
    mountedSplitBranches: new Map(),
    applyProjectedSplitRatios: () => false,
    schedulePaneTreeLayout: () => undefined,
    isPersistentThread: (thread: Record<string, any>) =>
      ['shell', 'psyche', 'coven-code', 'coven-attach'].includes(thread?.launch?.launchKind),
    nativeSessionRequest: (thread: Record<string, any>) => ({ id: thread.id }),
    createNativeSessionForThread: (thread: Record<string, any>) => (
      invoke
        ? invoke('native_session_create', { request: { id: thread.id } })
        : Promise.resolve()
    ),
    closingNativeProjectRoots: new Set<string>(),
    projectNativeSessionCreateCount: () => 0,
    beginWorkspaceSaveCriticalSection: async () => ({}),
    flushWorkspaceSaveCriticalSection: async () => undefined,
    finishWorkspaceSaveCriticalSection: async () => undefined,
    waitForProjectCloseRetry: async () => undefined,
    invoke: async () => [],
    attachThreadClient: dependencies.spawnPty || (() => Promise.resolve(true)),
    attachThreadClientAndResolveRecovery: dependencies.attachThreadClient
      || dependencies.spawnPty
      || (() => Promise.resolve(true)),
    paneLayoutFor: () => null,
    paneLayoutForThread: () => null,
    paneFocusEligible: () => true,
    paneSurfaceFocusEligible: () => true,
    resolvePaneFocusSuccessor: (
      _layout: PaneFocusLayout | null,
      preferredId: string | null,
      _threadsOnly?: boolean,
    ) => preferredId,
    ...dependencies,
  };
  const dependenciesWithFilesScope = withFilesScopeSelectionHelper(
    functionSource,
    resolvedDependencies,
  );
  const names = Object.keys(dependenciesWithFilesScope);
  const values = Object.values(dependenciesWithFilesScope);
  return Function(...names, `"use strict"; return (${source});`)(...values) as T;
}

export const spawnPtyRuntimeDeps = {
  attentionTracker: { forget: () => undefined },
  syncThreadAttentionChrome: () => undefined,
  ensureThreadPtyController(thread: Record<string, unknown>) {
    if (thread.terminalController) return thread.terminalController;
    const controller = {
      prepareForPtyStart: () => 1,
      restoreAfterFailedPtyStart: () => undefined,
      adoptRunningPty: () => Promise.resolve(false),
      markPtyStarted: () => Promise.resolve(false),
      stopPtyDelivery: () => undefined,
      dispose: () => undefined,
    };
    thread.terminalController = controller;
    return controller;
  },
};

export class FakeEventTarget {
  className = '';
  dataset: Record<string, string> = {};
  tabIndex = -1;
  parentElement: { getBoundingClientRect: () => Record<string, number> } | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  focusCalls = 0;

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  addEventListener(name: string, listener: (event: Record<string, unknown>) => void) {
    const listeners = this.listeners.get(name) || new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: (event: Record<string, unknown>) => void) {
    this.listeners.get(name)?.delete(listener);
  }

  dispatch(name: string, event: Record<string, unknown>) {
    this.listeners.get(name)?.forEach((listener) => listener(event));
  }

  focus() {
    this.focusCalls += 1;
  }
}

export class FakeMinimapElement extends FakeEventTarget {
  readonly tagName: string;
  type = '';
  textContent = '';
  children: FakeMinimapElement[] = [];
  parentNode: FakeMinimapElement | null = null;

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toUpperCase();
  }

  appendChild(child: FakeMinimapElement) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...children: FakeMinimapElement[]) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    children.forEach((child) => this.appendChild(child));
  }

  querySelector(selector: string): FakeMinimapElement | null {
    if (!selector.startsWith('.')) throw new Error(`unsupported selector ${selector}`);
    const className = selector.slice(1);
    const visit = (element: FakeMinimapElement): FakeMinimapElement | null => {
      if (element.className.split(/\s+/).includes(className)) return element;
      for (const child of element.children) {
        const match = visit(child);
        if (match) return match;
      }
      return null;
    };
    for (const child of this.children) {
      const match = visit(child);
      if (match) return match;
    }
    return null;
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }

  async emit(name: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners.get(name) ?? []) {
      await listener(event);
    }
  }
}

export type FocusReportPolicy = 'suppress' | 'allow';
type FocusReportToken = {
  report: string;
  policy: FocusReportPolicy;
};
export type PaneFocusThread = {
  id: string;
  kind: string;
  projectId: string;
  worktreePath: string;
  status: string;
  closing?: boolean;
  closeStarted?: boolean;
  hidden?: boolean;
  metricsGeneration?: number;
  metricsRefreshTimer?: number;
  startInFlight?: boolean;
  pane: { id: string } | null;
  host: { contains: (node: unknown) => boolean } | null;
  term: { blur: () => void; focus: () => void; dispose?: () => void } | null;
  terminalController?: {
    blur: () => void;
    focus: () => void;
    dispose?: () => void;
  } | null;
  internalFocusReportTokens?: FocusReportToken[];
};

export type PaneFocusLayout = {
  root: Record<string, unknown>;
  focusedLeafId: string | null;
  maximizedLeafId?: string | null;
  activeSetId?: string | null;
};

export function compilePaneFocusEligible(
  focusSets: Array<{ id: string; threadIds: string[] }>,
) {
  const findFocusSet = compileFunction<
    (id: string) => { id: string; threadIds: string[] } | null
  >(functionSource('findFocusSet'), { focusSets });
  const scopedPaneRoot = compileFunction<
    (layout: PaneFocusLayout) => Record<string, unknown> | null
  >(functionSource('scopedPaneRoot'), { findFocusSet, PsychePanes });
  return compileFunction<
    (layout: PaneFocusLayout | null, threadId: string) => boolean
  >(functionSource('paneFocusEligible'), { scopedPaneRoot, PsychePanes });
}

export function compilePaneFocusSuccessor(
  focusSets: Array<{ id: string; threadIds: string[] }>,
  canvasSurfaceById: (id: string) => PaneFocusThread | null,
  paneSurfaceFocusEligible: (
    layout: PaneFocusLayout | null,
    surface: PaneFocusThread | null,
  ) => boolean,
) {
  const findFocusSet = compileFunction<
    (id: string) => { id: string; threadIds: string[] } | null
  >(functionSource('findFocusSet'), { focusSets });
  const scopedPaneRoot = compileFunction<
    (layout: PaneFocusLayout) => Record<string, unknown> | null
  >(functionSource('scopedPaneRoot'), { findFocusSet, PsychePanes });
  return compileFunction<(
    layout: PaneFocusLayout | null,
    preferredId: string | null,
    threadsOnly?: boolean,
  ) => string | null>(functionSource('resolvePaneFocusSuccessor'), {
    canvasSurfaceById,
    paneSurfaceFocusEligible,
    scopedPaneRoot,
    PsychePanes,
  });
}

export function compileFocusTokenRuntime() {
  const isTerminalFocusReport = compileFunction<(data: unknown) => boolean>(
    functionSource('isTerminalFocusReport'),
    {},
  );
  const beginTerminalFocusReportToken = compileFunction<(
    thread: PaneFocusThread | null,
    report: string,
    policy: FocusReportPolicy,
  ) => FocusReportToken | null>(functionSource('beginTerminalFocusReportToken'), {
    isTerminalFocusReport,
  });
  const clearTerminalFocusReportToken = compileFunction<(
    thread: PaneFocusThread | null,
    token: FocusReportToken | null,
  ) => void>(functionSource('clearTerminalFocusReportToken'), {});
  const consumeTerminalFocusReportToken = compileFunction<(
    thread: PaneFocusThread | null,
    report: string,
  ) => FocusReportToken | null>(functionSource('consumeTerminalFocusReportToken'), {
    clearTerminalFocusReportToken,
  });
  const shouldSuppressTerminalData = compileFunction<(
    thread: PaneFocusThread | null,
    data: unknown,
  ) => boolean>(functionSource('consumeTerminalDataSuppression'), {
    isTerminalFocusReport,
    consumeTerminalFocusReportToken,
  });
  const withTerminalFocusReportToken = compileFunction<(<T>(
    thread: PaneFocusThread | null,
    report: string,
    policy: FocusReportPolicy,
    action: () => T,
  ) => T)>(functionSource('withTerminalFocusReportToken'), {
    beginTerminalFocusReportToken,
    clearTerminalFocusReportToken,
  });

  return {
    isTerminalFocusReport,
    beginTerminalFocusReportToken,
    clearTerminalFocusReportToken,
    shouldSuppressTerminalData,
    withTerminalFocusReportToken,
  };
}

export function createPaneFocusHarness(
  threads: PaneFocusThread[],
  activeThreadId: string,
  activeElement: unknown = null,
  layout: PaneFocusLayout | null = null,
  paneFocusEligible: (layout: PaneFocusLayout | null, threadId: string) => boolean =
    () => true,
) {
  threads.forEach((thread) => {
    if (thread.terminalController) return;
    thread.terminalController = {
      blur: () => thread.term?.blur(),
      focus: () => thread.term?.focus(),
      dispose: () => thread.term?.dispose?.(),
    };
  });
  const tokens = compileFocusTokenRuntime();
  const queued: Array<() => void> = [];
  const documentRef = { activeElement };
  const state = {
    activeProjectId: 'project-a',
    activeThreadId,
    activeFileId: null as string | null,
    threads,
  };
  const project = {
    id: 'project-a',
    root: '/repo',
    lastActiveThreadId: activeThreadId as string | null,
    selectedWorktreePath: '/repo' as string | null,
  };
  const attachedPanes = new Set(
    threads.map((thread) => thread.pane).filter((pane) => pane !== null),
  );
  const terminalHost = {
    hidden: false,
    contains: (pane: unknown) => attachedPanes.has(pane as { id: string }),
    replaceChildren: () => undefined,
    appendChild: () => undefined,
  };
  const requestAnimationFrame = (callback: () => void) => {
    queued.push(callback);
    return queued.length;
  };
  const browserPaneLifecycleStates = new WeakMap<object, { tearingDown: boolean }>();
  const browserPaneLifecycle = compileFunction<
    (thread: PaneFocusThread | null) => { tearingDown: boolean }
  >(functionSource('browserPaneLifecycle'), {
    browserPaneLifecycleStates,
  });
  const browserPaneIsClosing = compileFunction<
    (thread: PaneFocusThread | null) => boolean
  >(functionSource('browserPaneIsClosing'), {
    browserPaneLifecycle,
  });
  const paneSurfaceFocusEligible = compileFunction<(
    layout: PaneFocusLayout | null,
    surface: PaneFocusThread | null,
  ) => boolean>(functionSource('paneSurfaceFocusEligible'), {
    browserPaneIsClosing,
    paneFocusEligible,
  });
  const isLiveThread = (thread: PaneFocusThread | null) => (
    Boolean(thread) && !thread?.closing && state.threads.includes(thread as PaneFocusThread)
  );
  const focusedTerminalThreadForRender = compileFunction<
    () => PaneFocusThread | null
  >(functionSource('focusedTerminalThreadForRender'), {
    document: documentRef,
    state,
  });
  const restoreRenderedTerminalFocus = compileFunction<(
    thread: PaneFocusThread | null,
  ) => void>(functionSource('restoreRenderedTerminalFocus'), {
    requestAnimationFrame,
    isLiveThread,
    state,
    terminalHost,
    withTerminalFocusReportToken: tokens.withTerminalFocusReportToken,
  });
  const renderPaneWorkspace = compileFunction<(
    options?: {
      focusTargetThread?: PaneFocusThread | null;
      preserveTerminalFocus?: boolean;
    },
  ) => void>(functionSource('renderPaneWorkspace'), {
    terminalHost,
    focusedTerminalThreadForRender,
    withTerminalFocusReportToken: tokens.withTerminalFocusReportToken,
    stageBrowserSurface: () => undefined,
    stageGitSurface: () => undefined,
    activePaneLayout: () => null,
    renderTerminalEmptyState: () => undefined,
    renderPaneMinimap: () => undefined,
    filesPaneHasCanvasFocus: () => false,
    findOpenFile: () => null,
    state,
    restoreRenderedTerminalFocus,
    syncAllPtyVisibility: () => undefined,
  });
  const focusThread = compileFunction<(
    id: string,
    options?: { preserveFullscreenLeafId?: string; refreshStatus?: boolean },
  ) => Promise<boolean>>(functionSource('focusThread'), {
    findThread: (id: string) => state.threads.find((thread) => thread.id === id) || null,
    browserPaneIsClosing,
    showTerminalView: async () => true,
    focusedTerminalThreadForRender,
    markActiveSurface: () => undefined,
    state,
    findProject: (id: string) => id === project.id ? project : null,
    activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
    paneLayoutFor: () => layout,
    paneLayoutForThread: () => layout,
    paneFocusEligible,
    paneSurfaceFocusEligible,
    PsychePanes,
    withTerminalFocusReportToken: tokens.withTerminalFocusReportToken,
    renderPaneWorkspace,
    renderGitSurface: () => false,
    refreshSidebar: () => undefined,
    requestAnimationFrame,
    scheduleTerminalPaneFits: () => undefined,
    isLiveThread,
    terminalHost,
    syncBrowserBounds: () => undefined,
    setProjectStatus: () => undefined,
    statusLevel: () => 'ok',
    refreshStatusController: () => undefined,
  });

  return {
    ...tokens,
    attachedPanes,
    browserPaneLifecycle,
    documentRef,
    focusThread,
    focusedTerminalThreadForRender,
    paneSurfaceFocusEligible,
    project,
    queued,
    renderPaneWorkspace,
    state,
    terminalHost,
  };
}

export function createScopedFullscreenFocusHarness() {
  const member: PaneFocusThread = {
    id: 'thread-member',
    kind: 'shell',
    projectId: 'project-a',
    worktreePath: '/repo',
    status: 'running',
    pane: { id: 'pane-member' },
    host: { contains: () => false },
    term: null,
  };
  const excluded: PaneFocusThread = {
    id: 'thread-excluded',
    kind: 'shell',
    projectId: 'project-a',
    worktreePath: '/repo',
    status: 'running',
    pane: { id: 'pane-excluded' },
    host: { contains: () => false },
    term: null,
  };
  const layout: PaneFocusLayout = {
    root: PsychePanes.insertBelow(
      PsychePanes.createLeaf('leaf-excluded', excluded.id),
      'leaf-excluded',
      PsychePanes.createLeaf('leaf-member', member.id),
      'split-member',
    ),
    focusedLeafId: 'leaf-member',
    maximizedLeafId: 'leaf-member',
    activeSetId: 'set-1',
  };
  const paneFocusEligible = compilePaneFocusEligible([{
    id: 'set-1',
    threadIds: [member.id],
  }]);
  const harness = createPaneFocusHarness(
    [member, excluded],
    member.id,
    null,
    layout,
    paneFocusEligible,
  );
  return { excluded, harness, layout, member, paneFocusEligible };
}

export function createMinimapFocusHarness(targetKind: 'shell' | 'web') {
  const source: PaneFocusThread = {
    id: 'thread-source',
    kind: 'shell',
    projectId: 'project-a',
    worktreePath: '/repo',
    status: 'running',
    pane: { id: 'pane-source' },
    host: { contains: () => false },
    term: null,
  };
  const target: PaneFocusThread = {
    id: 'thread-target',
    kind: targetKind,
    projectId: 'project-a',
    worktreePath: '/repo',
    status: 'running',
    pane: { id: 'pane-target' },
    host: { contains: () => false },
    term: null,
  };
  const layout: PaneFocusLayout = {
    root: PsychePanes.insertBelow(
      PsychePanes.createLeaf('leaf-source', source.id),
      'leaf-source',
      PsychePanes.createLeaf('leaf-target', target.id),
      'split-target',
    ),
    focusedLeafId: 'leaf-source',
    maximizedLeafId: 'leaf-source',
  };
  const focusHarness = createPaneFocusHarness([source, target], source.id, null, layout);
  const terminalArea = new FakeMinimapElement('section');
  const renderPaneMinimap = compileFunction<
    (paneLayout: PaneFocusLayout, activeFile: unknown) => void
  >(functionSource('renderPaneMinimap'), {
    terminalArea,
    document: {
      createElement: (tagName: string) => new FakeMinimapElement(tagName),
    },
    paneMinimapItems: () => [{
      kind: 'pane',
      id: target.id,
      label: 'Target',
      detail: 'running',
      current: false,
      thread: target,
    }],
    paneGlyphFor: () => '❯_',
    sessionStatusClass: () => 'running',
    PsychePanes,
    filesPaneHasCanvasFocus: () => false,
    returnFromFileFocus: async () => false,
    focusThread: focusHarness.focusThread,
    restoreFileEditorFocus: () => undefined,
  });
  renderPaneMinimap(layout, null);
  const entry = terminalArea.querySelector('.minimap-pane');
  if (!entry) throw new Error('missing minimap pane');
  return { ...focusHarness, entry, layout, source, target };
}

export function createPaneRemovalLifecycleHarness(
  includeHealthySuccessor: boolean,
  staleDuringStop: 'tearing-down' | 'hidden' | null = null,
) {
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
  const tearingBrowser: PaneFocusThread = {
    id: 'thread-remove-browser',
    kind: 'web',
    projectId: 'project-a',
    worktreePath: '/repo',
    status: 'running',
    hidden: false,
    pane: { id: 'pane-remove-browser' },
    host: { contains: () => false },
    term: null,
  };
  const healthy: PaneFocusThread = {
    id: 'thread-remove-healthy',
    kind: 'shell',
    projectId: 'project-a',
    worktreePath: '/repo',
    status: 'running',
    hidden: false,
    pane: { id: 'pane-remove-healthy' },
    host: { contains: () => false },
    term: null,
  };
  let root = PsychePanes.insertBelow(
    PsychePanes.createLeaf('leaf-remove-source', source.id),
    'leaf-remove-source',
    PsychePanes.createLeaf('leaf-remove-browser', tearingBrowser.id),
    'split-remove-browser',
  );
  if (includeHealthySuccessor) {
    root = PsychePanes.insertBelow(
      root,
      'leaf-remove-browser',
      PsychePanes.createLeaf('leaf-remove-healthy', healthy.id),
      'split-remove-healthy',
    );
  }
  const layout: PaneFocusLayout = {
    root,
    focusedLeafId: 'leaf-remove-source',
    maximizedLeafId: 'leaf-remove-browser',
    activeSetId: 'set-remove',
  };
  const threads = includeHealthySuccessor
    ? [source, tearingBrowser, healthy]
    : [source, tearingBrowser];
  const focusSets = [{
    id: 'set-remove',
    threadIds: threads.map((thread) => thread.id),
  }];
  const paneFocusEligible = compilePaneFocusEligible(focusSets);
  const harness = createPaneFocusHarness(
    threads,
    source.id,
    null,
    layout,
    paneFocusEligible,
  );
  if (!staleDuringStop) {
    harness.browserPaneLifecycle(tearingBrowser).tearingDown = true;
  }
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
  const renderOptions: Array<{ preserveTerminalFocus?: boolean } | undefined> = [];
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
    paneFocusEligible,
    paneSurfaceFocusEligible: harness.paneSurfaceFocusEligible,
    resolvePaneFocusSuccessor,
    PsychePanes,
    renderPaneWorkspace: (options?: { preserveTerminalFocus?: boolean }) => {
      renderOptions.push(options);
      harness.renderPaneWorkspace(options);
    },
    refreshSidebar: () => undefined,
    refreshTabs: () => undefined,
  };

  async function remove(action: 'close' | 'hide') {
    if (action === 'close') {
      const closeThread = compileFunction<(id: string) => Promise<boolean>>(
        functionSource('closeThread'),
        {
          ...sharedDependencies,
          forgetThreadInSets: () => undefined,
          stopThreadPty: () => Promise.resolve().then(() => {
            if (staleDuringStop === 'tearing-down') {
              harness.browserPaneLifecycle(tearingBrowser).tearingDown = true;
            } else if (staleDuringStop === 'hidden') {
              tearingBrowser.hidden = true;
            }
            return true;
          }),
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
  }

  return {
    harness,
    healthy,
    layout,
    remove,
    renderOptions,
    tearingBrowser,
  };
}
