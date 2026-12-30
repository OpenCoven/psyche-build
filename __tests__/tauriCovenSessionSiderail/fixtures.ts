import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
});

const repoRoot = process.cwd();
export const mainJs = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/main.js'),
  'utf8',
);
export const styles = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/styles.css'),
  'utf8',
);
export const indexHtml = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/index.html'),
  'utf8',
);
// Use the same exports as the shell, including the production DOM renderer.
export const PsycheSessions = await import(pathToFileURL(join(
  repoRoot, 'native/desktop/psyche-build-tauri/web/sessions/session-entry.js',
)).href);
export const sessionRowSource = readFileSync(join(
  repoRoot, 'native/desktop/psyche-build-tauri/web/sessions/session-row.mjs',
), 'utf8');
export const PsychePanes = await import(pathToFileURL(join(
  repoRoot,
  'native/desktop/psyche-build-tauri/web/panes/pane-tree.mjs',
)).href);

export function extractFunctionSource(source: string, name: string) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const syncStart = source.indexOf(`function ${name}(`);
  const start = asyncStart === -1 ? syncStart : asyncStart;
  if (start === -1) throw new Error(`missing function ${name}`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function decodeHtml(value: string) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

type Listener = (event: FakeEvent) => unknown;

class FakeStyle {
  private readonly properties = new Map<string, string>();
  left = '';
  top = '';
  maxWidth = '';
  maxHeight = '';

  setProperty(name: string, value: string) {
    this.properties.set(name, String(value));
  }

  getPropertyValue(name: string) {
    return this.properties.get(name) ?? '';
  }

  removeProperty(name: string) {
    this.properties.delete(name);
  }
}

export class FakeEvent {
  target: FakeElement;
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  detail: number;
  clientX: number;
  clientY: number;
  propagationStopped = false;
  defaultPrevented = false;

  constructor(
    target: FakeElement,
    key = '',
    options: {
      shiftKey?: boolean; altKey?: boolean; detail?: number; clientX?: number; clientY?: number;
    } = {},
  ) {
    this.target = target;
    this.key = key;
    this.shiftKey = Boolean(options.shiftKey);
    this.altKey = Boolean(options.altKey);
    this.detail = options.detail ?? 1;
    this.clientX = options.clientX ?? 0;
    this.clientY = options.clientY ?? 0;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }
}

export class FakeElement {
  readonly tagName: string;
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  readonly innerHtmlAssignments: string[] = [];
  readonly style = new FakeStyle();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  className = '';
  title = '';
  type = '';
  value = '';
  disabled = false;
  spellcheck = true;
  autocomplete = '';
  focused = false;
  selected = false;
  hidden = false;
  private rect = {
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
  };
  private ownText = '';
  private html = '';

  constructor(tagName: string, private readonly ownerDocument: FakeDocument | null = null) {
    this.tagName = tagName.toUpperCase();
  }

  get classList() {
    return {
      contains: (name: string) => this.className.split(/\s+/).includes(name),
      add: (name: string) => {
        if (!this.className.split(/\s+/).includes(name)) {
          this.className = `${this.className} ${name}`.trim();
        }
      },
      toggle: (name: string, force: boolean) => {
        if (force) this.classList.add(name);
        else this.classList.remove(name);
      },
      remove: (name: string) => {
        this.className = this.className
          .split(/\s+/)
          .filter((candidate) => candidate && candidate !== name)
          .join(' ');
      },
    };
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.clearFocusWithinChildren();
    this.ownText = String(value);
    this.html = '';
    this.children = [];
  }

  get innerHTML() {
    return this.html;
  }

  set innerHTML(value: string) {
    this.clearFocusWithinChildren();
    this.html = String(value);
    this.ownText = '';
    this.children = [];
    this.innerHtmlAssignments.push(this.html);
    if (!this.html) return;

    // The production local-session row deliberately retains its existing
    // markup path. Parse only that small fixed shape.
    const title = /<span class="session-title">([\s\S]*?)<\/span>/.exec(this.html);
    const sub = /<span class="session-sub">([\s\S]*?)<\/span>/.exec(this.html);
    if (!title || !sub) return;
    // The glyph carries git-state classes, so keep the class list verbatim
    // rather than flattening it back to the bare hook.
    const glyph = /<span class="(session-glyph[^"]*)"[^>]*>([\s\S]*?)<\/span>/.exec(this.html);
    if (glyph) {
      const glyphElement = new FakeElement('span');
      glyphElement.className = glyph[1];
      glyphElement.textContent = decodeHtml(glyph[2]);
      this.appendChild(glyphElement);
    }
    const text = new FakeElement('span');
    text.className = 'session-text';
    const titleRow = new FakeElement('span');
    titleRow.className = 'session-title-row';
    const titleElement = new FakeElement('span');
    titleElement.className = 'session-title';
    titleElement.textContent = decodeHtml(title[1]);
    titleRow.appendChild(titleElement);
    if (this.html.includes('class="session-oncanvas"')) {
      const onCanvas = new FakeElement('span');
      onCanvas.className = 'session-oncanvas';
      titleRow.appendChild(onCanvas);
    }
    const subElement = new FakeElement('span');
    subElement.className = 'session-sub';
    subElement.textContent = decodeHtml(sub[1]);
    text.appendChild(titleRow);
    text.appendChild(subElement);
    this.appendChild(text);
    const stateWrap = new FakeElement('span');
    stateWrap.className = 'session-state';
    const dot = new FakeElement('span');
    dot.className = 'session-dot';
    stateWrap.appendChild(dot);
    const chip = /<span class="session-chip(?: muted)?">([\s\S]*?)<\/span>/.exec(this.html);
    if (chip) {
      const chipElement = new FakeElement('span');
      chipElement.className = 'session-chip';
      chipElement.textContent = decodeHtml(chip[1]);
      stateWrap.appendChild(chipElement);
    }
    this.appendChild(stateWrap);
    if (this.html.includes('class="session-close"')) {
      const close = new FakeElement('button');
      close.className = 'session-close';
      close.textContent = '×';
      this.appendChild(close);
    }
  }

  appendChild(child: FakeElement) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement) {
    const index = this.children.indexOf(child);
    if (index === -1) throw new Error('child not found');
    if (child.contains(this.ownerDocument?.activeElement ?? null) && this.ownerDocument) {
      if (this.ownerDocument.activeElement) this.ownerDocument.activeElement.focused = false;
      this.ownerDocument.activeElement = null;
    }
    this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  get isConnected(): boolean {
    if (this.parentNode) return this.parentNode.isConnected;
    return this.ownerDocument?.isConnectedRoot(this) ?? false;
  }

  get parentElement() {
    return this.parentNode;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  replaceChildren(...children: FakeElement[]) {
    this.clearFocusWithinChildren();
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    this.ownText = '';
    this.html = '';
    children.forEach((child) => this.appendChild(child));
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  focus() {
    if (this.ownerDocument?.activeElement) this.ownerDocument.activeElement.focused = false;
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  contains(candidate: FakeElement | null): boolean {
    if (!candidate) return false;
    if (candidate === this) return true;
    return this.children.some((child) => child.contains(candidate));
  }

  private clearFocusWithinChildren() {
    const activeElement = this.ownerDocument?.activeElement ?? null;
    if (activeElement !== this && this.contains(activeElement) && this.ownerDocument) {
      activeElement!.focused = false;
      this.ownerDocument.activeElement = null;
    }
  }

  select() {
    this.selected = true;
  }

  click() {
    const event = new FakeEvent(this);
    for (let element: FakeElement | null = this; element; element = element.parentElement) {
      for (const listener of element.listeners.get('click') ?? []) {
        void listener(event);
      }
      if (event.propagationStopped) break;
    }
  }

  matches(selector: string) {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector === '[data-tree-item]') return Boolean(this.dataset.treeItem);
    if (/^[a-z]+$/i.test(selector)) return this.tagName === selector.toUpperCase();
    const attributeSelector = /^([a-z]+)\[([^=\]]+)="([^"]*)"\]$/i.exec(selector);
    if (attributeSelector) {
      return this.tagName === attributeSelector[1].toUpperCase()
        && this.getAttribute(attributeSelector[2]) === attributeSelector[3];
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    for (let element: FakeElement | null = this; element; element = element.parentElement) {
      if (element.matches(selector)) return element;
    }
    return null;
  }

  addEventListener(name: string, listener: Listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  setBoundingClientRect(rect: Partial<typeof this.rect>) {
    this.rect = {
      ...this.rect,
      ...rect,
    };
    if (!('right' in rect)) this.rect.right = this.rect.left + this.rect.width;
    if (!('bottom' in rect)) this.rect.bottom = this.rect.top + this.rect.height;
    if (!('width' in rect)) this.rect.width = this.rect.right - this.rect.left;
    if (!('height' in rect)) this.rect.height = this.rect.bottom - this.rect.top;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  async emit(
    name: string,
    options: {
      target?: FakeElement;
      key?: string;
      shiftKey?: boolean;
      altKey?: boolean;
      detail?: number;
      clientX?: number;
      clientY?: number;
    } = {},
  ) {
    const event = new FakeEvent(options.target ?? this, options.key, options);
    for (const listener of this.listeners.get(name) ?? []) {
      await listener(event);
    }
    return event;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const classSelector = selector.startsWith('.') ? selector.slice(1) : null;
    const treeItemSelector = selector === '[data-tree-item]';
    const tagSelector = !classSelector && !treeItemSelector && /^[a-z]+$/i.test(selector)
      ? selector.toUpperCase()
      : null;
    const attributeSelector = !classSelector && !treeItemSelector
      ? /^([a-z]+)\[([^=\]]+)="([^"]*)"\]$/i.exec(selector)
      : null;
    if (!classSelector && !treeItemSelector && !tagSelector && !attributeSelector) {
      throw new Error(`unsupported selector ${selector}`);
    }
    const matches: FakeElement[] = [];
    const visit = (element: FakeElement) => {
      if (classSelector && element.classList.contains(classSelector)) matches.push(element);
      if (treeItemSelector && element.dataset.treeItem) matches.push(element);
      if (tagSelector && element.tagName === tagSelector) matches.push(element);
      if (attributeSelector &&
          element.tagName === attributeSelector[1].toUpperCase() &&
          element.getAttribute(attributeSelector[2]) === attributeSelector[3]) {
        matches.push(element);
      }
      element.children.forEach(visit);
    };
    this.children.forEach(visit);
    return matches;
  }
}

class FakeDocument {
  readonly body: FakeElement;
  readonly created: FakeElement[] = [];
  private readonly connectedRoots = new Set<FakeElement>();
  private readonly listeners = new Map<string, Listener[]>();
  activeElement: FakeElement | null = null;

  constructor() {
    this.body = new FakeElement('body', this);
    this.connectRoot(this.body);
  }

  createElementNS(_namespace: string, tagName: string) { return this.createElement(tagName); }

  connectRoot(element: FakeElement) {
    this.connectedRoots.add(element);
  }

  isConnectedRoot(element: FakeElement) {
    return this.connectedRoots.has(element);
  }

  createElement(tagName: string) {
    const element = new FakeElement(tagName, this);
    this.created.push(element);
    return element;
  }

  addEventListener(name: string, listener: Listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  async emit(
    name: string,
    options: {
      target?: FakeElement;
      key?: string;
      shiftKey?: boolean;
      altKey?: boolean;
      detail?: number;
      clientX?: number;
      clientY?: number;
    } = {},
  ) {
    const event = new FakeEvent(options.target ?? this.body, options.key, options);
    for (const listener of this.listeners.get(name) ?? []) {
      await listener(event);
    }
    return event;
  }

  querySelector() {
    return null;
  }
}

export type Project = {
  id: string;
  name: string;
  root: string;
  collapsed?: boolean;
  sessionOrder?: string[];
  selectedWorktreePath?: string;
  worktrees?: Array<{
    path: string;
    branch: string | null;
    is_main: boolean;
    dirty: boolean;
    missing: boolean;
    prunable?: boolean;
    bare?: boolean;
    collapsed?: boolean;
  }>;
};
export type LocalThread = {
  id: string;
  projectId: string;
  name: string;
  needsAttention?: boolean;
  status?: string;
  spawning?: boolean;
  hidden?: boolean;
  closing?: boolean;
  closeStarted?: boolean;
  launch?: {
    covenSessionId?: string | null;
    launchKind?: string | null;
    command?: string;
    args?: string[];
  };
  worktreePath?: string;
  kind?: string;
  lastOutputAt?: number;
  isWorking?: boolean;
};
export type RemoteSession = {
  id: string;
  projectRoot: string;
  labels?: string[];
  title?: string;
  harness?: string;
  status?: string;
  updatedAt?: string;
  cwd?: string;
};

export function createRenderer(options: {
  projects?: Project[];
  threads?: LocalThread[];
  sessions?: RemoteSession[];
  projectAppearances?: Record<string, { accent?: string; glyph?: string }>;
  phase?: string;
  message?: string | null;
  stale?: boolean;
  composerQuery?: string;
  activeProjectId?: string | null;
  activeThreadId?: string | null;
  openCovenSession?: (project: Project, session: RemoteSession) => unknown;
  invoke?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  refreshCovenSessions?: (options?: { force?: boolean }) => Promise<unknown>;
  openProjectAppearancePopover?: (project: Project, anchor: FakeElement) => unknown;
  realEdit?: boolean;
  canvasThreadIds?: string[];
  paneLayout?: { maximizedLeafId?: string | null };
  selectedSessionKey?: string;
  typeFilter?: string;
  projectFilter?: string[];
  localStorageReadError?: unknown;
  localStorageWriteError?: unknown;
} = {}) {
  const document = new FakeDocument();
  const sessionListEl = new FakeElement('div', document);
  const composerInputEl = new FakeElement('textarea', document);
  document.connectRoot(sessionListEl);
  document.connectRoot(composerInputEl);
  composerInputEl.value = options.composerQuery ?? '';
  const projectAppearancesKey = 'psyche.tauri.project-appearances.v1';
  const storage = new Map<string, string>();
  if (options.projectAppearances) {
    storage.set(projectAppearancesKey, JSON.stringify(options.projectAppearances));
  }
  const localStorage = {
    getItem: vi.fn((key: string) => {
      if (options.localStorageReadError && key === projectAppearancesKey) {
        throw options.localStorageReadError;
      }
      return storage.get(key) ?? null;
    }),
    setItem: vi.fn((key: string, value: string) => {
      if (options.localStorageWriteError) throw options.localStorageWriteError;
      storage.set(key, String(value));
    }),
  };
  const state = {
    env: { home: '/Users/val' },
    projects: options.projects ?? [{ id: 'alpha', name: 'Alpha', root: '/alpha' }],
    threads: options.threads ?? [],
    activeProjectId: options.activeProjectId ?? null,
    activeThreadId: options.activeThreadId ?? null,
    workspaceRestorePending: false,
    startingThreads: [] as LocalThread[],
  };
  const reorderPress = vi.fn<(...args: unknown[]) => unknown>();
  const discovery = {
    phase: options.phase ?? 'ready',
    sessionsByProject: PsycheSessions.groupCovenSessions(options.sessions ?? []),
    message: options.message ?? null,
    requestId: 1,
    refreshedAt: 1,
    stale: options.stale ?? false,
  };
  const setActiveProject = vi.fn<(...args: unknown[]) => unknown>().mockResolvedValue(true);
  const activateProjectWorktree = vi.fn(async (project: Project, worktreePath: string) => {
    const previousWorktreePath = project.selectedWorktreePath;
    project.selectedWorktreePath = worktreePath;
    if (project.id !== state.activeProjectId) {
      if (!(await setActiveProject(project.id))) {
        project.selectedWorktreePath = previousWorktreePath;
        return false;
      }
      state.activeProjectId = project.id;
    }
    return true;
  });
  const activeWorkspaceRoot = (project: Project) =>
    project.selectedWorktreePath ?? project.worktrees?.find((worktree) => worktree.is_main)?.path ??
    project.worktrees?.[0]?.path ?? project.root;
  const findThread = (id: string | null | undefined) =>
    state.threads.find((thread) => thread.id === id) ?? null;
  const findProject = (id: string | null | undefined) =>
    state.projects.find((project) => project.id === id) ?? null;
  const focusThread = vi.fn<(id: string, options?: { preserveFullscreenLeafId?: string }) => Promise<void>>().mockResolvedValue(undefined);
  const closeThread = vi.fn<(...args: unknown[]) => unknown>();
  const closeBrowserPane = vi.fn<(...args: unknown[]) => unknown>();
  const hideThread = vi.fn<(...args: unknown[]) => unknown>();
  const editLabelInline = vi.fn<(...args: unknown[]) => unknown>();
  const renameThread = vi.fn((id: string, value: string) => {
    const thread = state.threads.find((candidate) => candidate.id === id);
    if (!thread) return false;
    thread.name = value.trim();
    return true;
  });
  const realEditLabelInline = Function(
    'document', 'editingContext', 'requestAnimationFrame',
    `"use strict"; ${extractFunctionSource(mainJs, 'editLabelInline')}; return editLabelInline;`,
  )(
    document,
    null,
    (callback: () => void) => callback(),
  ) as (element: FakeElement, surface: string, editOptions: unknown) => void;
  const editLabelInlineImpl = options.realEdit ? realEditLabelInline : editLabelInline;
  const openCovenSession = vi.fn(options.openCovenSession ?? (() => Promise.resolve()));
  const invoke = vi.fn(options.invoke ?? (() => Promise.resolve()));
  const refreshCovenSessions = vi.fn(options.refreshCovenSessions ?? (() => Promise.resolve()));
  const setStatus = vi.fn<(...args: unknown[]) => unknown>();
  const statusAlertEl = new FakeElement('div', document);
  statusAlertEl.setAttribute('role', 'alert');
  const toastEl = new FakeElement('div', document);
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  const toastTimeouts: number[] = [];
  const onCanvasIds = options.canvasThreadIds ?? [];
  const canvasThreadIds = vi.fn(() => onCanvasIds);
  const settings = {
    selectedSessionKey: options.selectedSessionKey ?? '',
    sessionFilter: options.typeFilter ?? 'all',
    projectFilter: options.projectFilter ?? [],
    sidebarTab: 'sessions',
  };
  const saveSettings = vi.fn<(...args: unknown[]) => unknown>();
  const saveWorkspaceSoon = vi.fn<(...args: unknown[]) => unknown>();
  const setSessionTypeFilter = vi.fn<(...args: unknown[]) => unknown>();
  const openSessionContextMenu = vi.fn<(
    event: FakeEvent,
    actions: Array<{ label: string; run: () => unknown }>,
    anchor?: FakeElement,
  ) => void>();
  const openProjectAppearancePopover = vi.fn(
    options.openProjectAppearancePopover ?? (() => undefined),
  );
  const removeProject = vi.fn<(...args: unknown[]) => unknown>().mockResolvedValue(true);
  const paneGlyphFor = (kind: string) =>
    kind === 'shell' ? '❯_' : kind === 'web' ? '◍' : '✳';

  const sources = [
    'var SESSION_CLOSE_SECONDS = 3;',
    'var armedSessionClose = null;',
    'var covenSessionCloseFlights = new Set();',
    'var covenSessionMutationGeneration = 0;',
    'var PROJECT_APPEARANCES_KEY = "psyche.tauri.project-appearances.v1";',
    'var deferredStatusMessages = [];',
    'var statusAlertEl = seedStatusAlertEl;',
    'var toastEl = seedToastEl;',
    'var toastTimer = 0;',
    'var sessionTreeFocusKey = "";',
    'var isRestoringWorkspace = false;',
    'var browserPaneLifecycleStates = new WeakMap();',
    extractFunctionSource(mainJs, 'toast'),
    extractFunctionSource(mainJs, 'showStatusError'),
    extractFunctionSource(mainJs, 'queueDeferredStatus'),
    extractFunctionSource(mainJs, 'flushDeferredStatusMessages'),
    extractFunctionSource(mainJs, 'loadProjectAppearances'),
    'var projectAppearances = loadProjectAppearances();',
    extractFunctionSource(mainJs, 'paneLayoutKey'),
    extractFunctionSource(mainJs, 'isDormantThread'),
    extractFunctionSource(mainJs, 'syncLocalSidebarStatusKeys'),
    extractFunctionSource(mainJs, 'covenRootDepth'),
    extractFunctionSource(mainJs, 'covenProjectCandidate'),
    extractFunctionSource(mainJs, 'compareCovenProjectCandidates'),
    extractFunctionSource(mainJs, 'covenSessionAssignments'),
    extractFunctionSource(mainJs, 'covenSessionsForProject'),
    extractFunctionSource(mainJs, 'covenInlineState'),
    extractFunctionSource(mainJs, 'covenToneClass'),
    extractFunctionSource(mainJs, 'sessionLaneLabel'),
    extractFunctionSource(mainJs, 'disarmSessionClose'),
    extractFunctionSource(mainJs, 'armSessionClose'),
    extractFunctionSource(mainJs, 'closeCovenSession'),
    extractFunctionSource(mainJs, 'threadCovenSessionId'),
    // createCovenSessionRow is gone on this branch and isReusableCovenAttachment
    // is not on renderSessionList's path any more — the sidebar tree below
    // reaches attachment state through covenRowAttached instead.
    extractFunctionSource(mainJs, 'covenRowAttached'),
    'var sessionTypeFilter = seedSessionTypeFilter;',
    extractFunctionSource(mainJs, 'attachTooltip'),
    extractFunctionSource(mainJs, 'appendHighlightedText'),
    extractFunctionSource(mainJs, 'createDisclosure'),
    extractFunctionSource(mainJs, 'createStatusIndicator'),
    extractFunctionSource(mainJs, 'visibleSessionTreeItems'),
    extractFunctionSource(mainJs, 'focusSessionTreeItem'),
    extractFunctionSource(mainJs, 'parentSessionTreeItem'),
    extractFunctionSource(mainJs, 'firstChildSessionTreeItem'),
    extractFunctionSource(mainJs, 'toggleSessionTreeDisclosure'),
    extractFunctionSource(mainJs, 'activateSessionTreeItem'),
    extractFunctionSource(mainJs, 'handleSessionTreeKeydown'),
    extractFunctionSource(mainJs, 'restoreSessionTreeFocus'),
    extractFunctionSource(mainJs, 'threadIsToolPane'),
    extractFunctionSource(mainJs, 'sessionCloseLabel'),
    extractFunctionSource(mainJs, 'localSessionContextActions'),
    extractFunctionSource(mainJs, 'withBranchContextActions'),
    'var projectAppearancePopover = null;',
    'var projectAppearancePopoverRestoreKey = "";',
    extractFunctionSource(mainJs, 'closeProjectAppearancePopover'),
    extractFunctionSource(mainJs, 'projectAppearanceContextActions'),
    extractFunctionSource(mainJs, 'saveProjectAppearances'),
    extractFunctionSource(mainJs, 'applyProjectAppearance'),
    extractFunctionSource(mainJs, 'browserPaneLifecycle'),
    extractFunctionSource(mainJs, 'browserPaneIsClosing'),
    // The project row's controls run in tauriProjectPaneToggle.test.ts.
    'var filesPanes = new Map();',
    'function filesPaneKey(projectId, root) { return projectId + "\\n" + root; }',
    extractFunctionSource(mainJs, 'findBrowserPane'),
    extractFunctionSource(mainJs, 'hiddenProjectPanes'),
    extractFunctionSource(mainJs, 'projectBrowserIsOpen'),
    'function showHiddenProjectPanes() {}',
    'function toggleProjectBrowser() {}',
    extractFunctionSource(mainJs, 'findFocusableThread'),
    extractFunctionSource(mainJs, 'focusThreadFromSidebar'),
    // Tree motion is exercised in tauriBranchedTree.test.ts.
    'function captureSessionTreeMotion() { return null; }',
    'function settleSessionTreeMotion() {}',
    extractFunctionSource(mainJs, 'activeProject'),
    extractFunctionSource(mainJs, 'syncSidebarProjectFilter'),
    extractFunctionSource(mainJs, 'setSessionGlyph'),
    extractFunctionSource(mainJs, 'wireLocalRow'),
    extractFunctionSource(mainJs, 'wireCovenRow'),
    'var revealedSessionKey = "";',
    'function sessionVirtualScrollTop() { return sessionListEl.scrollTop; }',
    'function collectionRowHeight(element, property, fallback) { return fallback; }',
    'function createVirtualListSpacer() { return document.createElement("div"); }',
    'function sessionOuterScrollTopForRow(index, height) { return index * height; }',
    extractFunctionSource(mainJs, 'selectedSidebarKey'),
    extractFunctionSource(mainJs, 'revealSelectedSession'),
    extractFunctionSource(mainJs, 'syncSessionOrder'),
    extractFunctionSource(mainJs, 'moveSessionRow'),
    extractFunctionSource(mainJs, 'nudgeSessionRow'),
    // Dragging is exercised in tauriSessionReorder.test.ts.
    'var sessionReorder = { paint: function () {}, press: seedReorderPress };',
    extractFunctionSource(mainJs, 'renderSessionList'),
  ];
  const harness = Function(
    'document', 'sessionListEl', 'editingContext', 'state',
    'covenDiscovery', 'PsycheSessions', 'sessionStatusClass', 'shortenRoot',
    'escapeHtml', 'setActiveProject', 'activeWorkspaceRoot', 'focusThread', 'closeThread',
    'closeBrowserPane',
    'requestThreadClose', 'hideThread', 'renameThread', 'editLabelInline',
    'openCovenSession', 'setStatus',
    'canvasThreadIds', 'paneGlyphFor', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    'refreshSidebar', 'paneLayoutForThread',
    'settings', 'saveSettings', 'seedSessionTypeFilter', 'findThread', 'findProject',
    'saveWorkspaceSoon', 'activateProjectWorktree', 'showProjectFiles', 'setSessionTypeFilter',
    'openSessionContextMenu', 'openProjectAppearancePopover', 'removeProject',
    'invoke', 'refreshCovenSessions', 'localStorage', 'seedStatusAlertEl', 'seedToastEl',
    'seedReorderPress',
    `"use strict"; ${sources.join('\n')}; return {
      render: function () {
        renderSessionList();
        flushDeferredStatusMessages();
      },
      setDiscovery: function (value) { covenDiscovery = value; },
      armSessionClose: armSessionClose,
      disarmSessionClose: disarmSessionClose,
      closeCovenSession: closeCovenSession,
      handleTreeKeydown: handleSessionTreeKeydown,
      moveSessionRow: moveSessionRow,
      saveProjectAppearances: saveProjectAppearances,
      applyProjectAppearance: applyProjectAppearance,
      browserPaneLifecycle: browserPaneLifecycle,
      projectAppearances: function () { return projectAppearances; },
      sessionTreeFocusKey: function () { return sessionTreeFocusKey; },
      setProjectAppearancePopover: function (popover, restoreKey) {
        projectAppearancePopover = popover;
        projectAppearancePopoverRestoreKey = restoreKey || "";
      }
    };`,
  )(
    document,
    sessionListEl,
    null,
    state,
    discovery,
    PsycheSessions,
    (thread: LocalThread) => thread.spawning || thread.status === 'starting'
      ? 'starting'
      : thread.status === 'running'
        ? 'running'
        : thread.status === 'exited' ? 'exited' : '',
    (root: string) => root,
    (value: string) => String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;'),
    setActiveProject,
    activeWorkspaceRoot,
    focusThread,
    closeThread,
    closeBrowserPane,
    (thread: { id: string; kind?: string } | null) => {
      if (!thread) return Promise.resolve(false);
      if (thread.kind === 'web') return Promise.resolve(closeBrowserPane(thread));
      return Promise.resolve(closeThread(thread.id));
    },
    hideThread,
    renameThread,
    editLabelInlineImpl,
    openCovenSession,
    setStatus,
    canvasThreadIds,
    paneGlyphFor,
    setInterval,
    clearInterval,
    (_callback: () => void, delay: number) => {
      toastTimeouts.push(delay);
      return 1;
    },
    () => undefined,
    () => { harness.render(); },
    () => options.paneLayout ?? null,
    settings,
    saveSettings,
    settings.sessionFilter,
    findThread,
    findProject,
    saveWorkspaceSoon,
    activateProjectWorktree,
    () => Promise.resolve(false),
    setSessionTypeFilter,
    openSessionContextMenu,
    openProjectAppearancePopover,
    removeProject,
    invoke,
    refreshCovenSessions,
    localStorage,
    statusAlertEl,
    toastEl,
    reorderPress,
  ) as {
    render: () => void;
    setDiscovery: (value: typeof discovery) => void;
    armSessionClose: (
      host: FakeElement, close: FakeElement, label: string, onConfirm: () => unknown,
    ) => void;
    disarmSessionClose: (options?: { restoreFocus?: boolean }) => void;
    closeCovenSession: (session: RemoteSession) => Promise<boolean>;
    handleTreeKeydown: (event: FakeEvent) => void;
    moveSessionRow: (projectId: string, key: string, targetKey: string, after: boolean) => boolean;
    saveProjectAppearances: () => boolean;
    applyProjectAppearance: (
      project: Project | null | undefined,
      patch: { accent?: string | null; glyph?: string | null } | null,
    ) => boolean;
    browserPaneLifecycle: (thread: LocalThread) => { tearingDown: boolean };
    projectAppearances: () => Record<string, { accent?: string; glyph?: string }>;
    sessionTreeFocusKey: () => string;
    setProjectAppearancePopover: (popover: FakeElement | null, restoreKey?: string) => void;
    settings: typeof settings;
    saveSettings: typeof saveSettings;
    saveWorkspaceSoon: typeof saveWorkspaceSoon;
  };

  return {
    ...harness,
    reorderPress,
    document,
    sessionListEl,
    composerInputEl,
    state,
    discovery,
    settings,
    saveSettings,
    saveWorkspaceSoon,
    setSessionTypeFilter,
    openSessionContextMenu,
    setActiveProject,
    activateProjectWorktree,
    focusThread,
    closeThread,
    hideThread,
    renameThread,
    editLabelInline,
    openCovenSession,
    invoke,
    localStorage,
    refreshCovenSessions,
    setStatus,
    statusAlertEl,
    toastEl,
    toastTimeouts,
    canvasThreadIds,
    openProjectAppearancePopover,
    removeProject,
  };
}

export function createSessionContextMenuHarness(options: {
  removeProject?: () => Promise<boolean> | boolean;
} = {}) {
  const document = new FakeDocument();
  const sessionListEl = new FakeElement('div', document);
  document.connectRoot(sessionListEl);

  const project = new FakeElement('div', document);
  project.className = 'session-project';
  project.dataset.treeItem = 'project';
  project.dataset.projectId = 'psyche';
  project.dataset.treeKey = 'project:psyche';
  project.setAttribute('tabindex', '0');
  sessionListEl.appendChild(project);

  const openProjectAppearancePopover = vi.fn<(...args: unknown[]) => unknown>();
  const removeProject = vi.fn(options.removeProject ?? (() => Promise.resolve(true)));
  const windowValue = { innerWidth: 1280, innerHeight: 720 };
  const projectValue = { id: 'psyche', name: 'PSYCHE-BUILD', root: '/repo/psyche-build' };
  const harness = Function(
    'document', 'window', 'sessionListEl', 'findProject', 'openProjectAppearancePopover', 'removeProject',
    `"use strict";
    var sessionTreeFocusKey = "";
    var projectAppearancePopover = null;
    var state = { activeProjectId: "psyche" };
    function closeProjectAppearancePopover() {}
    var sessionContextMenu = null;
    var sessionContextMenuRestoreKey = "";
    var state = { activeProjectId: null };
    ${extractFunctionSource(mainJs, 'visibleSessionTreeItems')}
    ${extractFunctionSource(mainJs, 'focusSessionTreeItem')}
    ${extractFunctionSource(mainJs, 'parentSessionTreeItem')}
    ${extractFunctionSource(mainJs, 'firstChildSessionTreeItem')}
    ${extractFunctionSource(mainJs, 'toggleSessionTreeDisclosure')}
    ${extractFunctionSource(mainJs, 'activateSessionTreeItem')}
    ${extractFunctionSource(mainJs, 'restoreSessionTreeFocus')}
    ${extractFunctionSource(mainJs, 'projectAppearanceContextActions')}
    ${extractFunctionSource(mainJs, 'closeSessionContextMenu')}
    ${extractFunctionSource(mainJs, 'openSessionContextMenu')}
    ${extractFunctionSource(mainJs, 'handleSessionTreeKeydown')}
    return {
      closeSessionContextMenu: closeSessionContextMenu,
      handleTreeKeydown: handleSessionTreeKeydown,
      sessionContextMenu: function () { return sessionContextMenu; },
      sessionTreeFocusKey: function () { return sessionTreeFocusKey; },
      removeProject: removeProject
    };`,
  )(
    document,
    windowValue,
    sessionListEl,
    (id: string) => (id === projectValue.id ? projectValue : null),
    openProjectAppearancePopover,
    removeProject,
  ) as {
    closeSessionContextMenu: (options?: { restoreFocus?: boolean }) => void;
    handleTreeKeydown: (event: FakeEvent) => void;
    sessionContextMenu: () => FakeElement | null;
    sessionTreeFocusKey: () => string;
    removeProject: typeof removeProject;
  };

  return {
    ...harness,
    document,
    sessionListEl,
    project,
    openProjectAppearancePopover,
    removeProject,
  };
}

export function textOf(elements: FakeElement[]) {
  return elements.map((element) => element.textContent);
}

export function descendants(element: FakeElement) {
  const result: FakeElement[] = [];
  const visit = (node: FakeElement) => {
    result.push(node);
    node.children.forEach(visit);
  };
  element.children.forEach(visit);
  return result;
}

/**
 * This branch folds Coven sessions into the unified session tree, so the
 * bespoke `.session-coven-row` builder is gone. A Coven row is now a
 * `.session-row` carrying dataset.sessionId; a local pane carries
 * dataset.threadId. These two helpers keep the assertions below expressed in
 * terms of what a row *is* rather than which builder happened to make it, so
 * they survive the next rendering change too.
 */
export function covenRows(element: FakeElement) {
  return element.querySelectorAll('.session-row').filter((row) => row.dataset.sessionId);
}

export function localRows(element: FakeElement) {
  return element.querySelectorAll('.session-row').filter((row) => row.dataset.threadId);
}

export function projectNamesWithRows(element: FakeElement) {
  return element.querySelectorAll('.session-project')
    .filter((project) => Boolean(project.querySelector('.session-row')))
    .map((project) => project.querySelector('.session-project-name')?.textContent ?? '');
}
