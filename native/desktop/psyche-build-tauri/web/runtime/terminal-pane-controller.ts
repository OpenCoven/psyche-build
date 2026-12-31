import type { FrameScheduler } from './frame-scheduler';
import {
  createPtyClient,
  routePtyBatch,
  type PtyClientController,
  type PtyClientOptions,
  type PtyDataBatch,
} from './pty-client';

export type RendererState = 'initializing' | 'webgl' | 'recovering' | 'fallback' | 'disposed';
export type RendererFallbackReason =
  | 'webgl_unavailable'
  | 'webgl_setup_failed'
  | 'webgl_recovery_failed'
  | 'webgl_recovery_cooldown';

export interface VisibilityState {
  documentVisible: boolean;
  paneVisible: boolean;
  intersecting: boolean;
}

export interface RendererSnapshot {
  state: RendererState;
  fallbackReason: RendererFallbackReason | null;
  visibility: VisibilityState;
  effectiveVisible: boolean;
  queuedWrites: number;
  syntheticQueuedWrites: number;
  syntheticRetainedBytes: number;
  writeInProgress: boolean;
}

export interface TerminalDisposable {
  dispose(): void;
}

export interface TerminalContainer {
  isConnected: boolean;
  clientWidth: number;
  clientHeight: number;
}

interface BoxProbe {
  getBoundingClientRect(): { width: number; height?: number };
}

interface TerminalElement extends BoxProbe {
  parentElement?: BoxProbe | null;
  querySelector(selector: string): BoxProbe | null;
  ownerDocument: {
    defaultView: {
      devicePixelRatio?: number;
      getComputedStyle(root: TerminalElement): { paddingLeft: string; paddingRight: string; paddingTop?: string; paddingBottom?: string };
    } | null;
    fonts?: {
      status: string;
      ready: Promise<unknown>;
      addEventListener(name: string, listener: () => void): void;
      removeEventListener(name: string, listener: () => void): void;
    };
  };
}

export interface TerminalAdapter {
  parser?: {
    registerCsiHandler(
      id: { prefix?: string; intermediates?: string; final: string },
      handler: (params: (number | number[])[]) => boolean,
    ): TerminalDisposable;
    registerDcsHandler(
      id: { intermediates: string; final: string },
      handler: (data: string, params: (number | number[])[]) => boolean,
    ): TerminalDisposable;
    registerOscHandler(id: number, handler: (data: string) => boolean): TerminalDisposable;
  };
  element?: TerminalElement;
  // Optional dimensions from the same renderer used by the vendored FitAddon.
  _core?: {
    _renderService?: { dimensions?: { device?: { cell?: { width?: number; height?: number } } } };
    _bufferService?: { buffers?: { alt?: {
      lines: { length: number; maxLength: number };
      ybase: number;
      resize(cols: number, rows: number): void;
    } } };
  };
  resize?(cols: number, rows: number): void;
  cols: number;
  rows: number;
  options?: Record<string, unknown>;
  buffer?: {
    active?: {
      baseY: number;
      cursorY: number;
      getLine(row: number): { translateToString(trimRight?: boolean): string } | undefined;
    };
  };
  loadAddon(addon: TerminalDisposable): void;
  open(container: TerminalContainer): void;
  write(data: string | Uint8Array, callback?: () => void): void;
  onData(listener: (data: string) => void): TerminalDisposable;
  onBell?(listener: () => void): TerminalDisposable;
  focus(): void;
  blur?(): void;
  dispose(): void;
}

export interface FitAddonAdapter extends TerminalDisposable {
  proposeDimensions?(): { cols: number; rows: number } | undefined;
  fit(): void;
}

export interface WebglAddonAdapter extends TerminalDisposable {
  onContextLoss?(listener: () => void): TerminalDisposable | void;
}

export interface TerminalPanePtyClient extends PtyClientController {
  receive(batch: PtyDataBatch): boolean;
}

export type TerminalFactory = (options: Record<string, unknown>) => TerminalAdapter;
export type FitAddonFactory = (terminal: TerminalAdapter) => FitAddonAdapter | null;
export type WebglAddonFactory = () => WebglAddonAdapter | null;
export type TerminalPanePtyFactory = (options: PtyClientOptions) => TerminalPanePtyClient;

export interface TerminalPaneController extends PtyClientController {
  markPtyStarted(attempt?: number, generation?: number, transport?: 'tmux'): Promise<boolean>;
  receive(batch: PtyDataBatch): boolean;
  setVisibility(state: VisibilityState): Promise<boolean>;
  scheduleFit(): void;
  focus(): void;
  blur(): void;
  write(data: string | Uint8Array, callback?: () => void): void;
  tail(lines: number): string;
  setTheme(theme: Record<string, unknown>): void;
  dimensions(): { cols: number; rows: number };
  rendererSnapshot(): RendererSnapshot;
  compatibilityTerminal(): TerminalAdapter;
}

interface ObserverAdapter {
  observe(target: TerminalContainer): void;
  disconnect(): void;
}

type OwnedTimer = {
  active: boolean;
  handle: ReturnType<typeof setTimeout>;
};

interface VisibilityDocument {
  visibilityState?: string;
  hidden?: boolean;
  addEventListener(name: 'visibilitychange', listener: () => void): void;
  removeEventListener(name: 'visibilitychange', listener: () => void): void;
}

export interface TerminalPaneControllerOptions {
  paneId: string;
  threadId: string;
  container: TerminalContainer;
  frameScheduler: FrameScheduler;
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  initialVisibility?: VisibilityState;
  isSelected?: () => boolean;
  terminalOptions?: Record<string, unknown>;
  terminalFactory?: TerminalFactory;
  fitAddonFactory?: FitAddonFactory;
  webglAddonFactory?: WebglAddonFactory;
  ptyFactory?: TerminalPanePtyFactory;
  createResizeObserver?: (callback: () => void) => ObserverAdapter | null;
  createIntersectionObserver?: (
    callback: (entries: Array<{ isIntersecting: boolean }>) => void,
  ) => ObserverAdapter | null;
  documentTarget?: VisibilityDocument | null;
  onData?: (data: string) => void;
  onBell?: () => void;
  registerLinks?: (
    terminal: TerminalAdapter,
    container: TerminalContainer,
  ) => TerminalDisposable | void;
  now?: () => number;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  reportError?: (error: unknown, operation: string) => void;
}

type QueuedWrite = {
  source: 'pty' | 'synthetic';
  generation?: number;
  data: Uint8Array;
  complete: () => void;
};

const HIDDEN_DRAIN_MS = 100;
// A pane that stops intersecting because the canvas is being rebuilt around it
// is not hidden, it is mid-layout. Charging it the hidden cadence for that would
// make every rebuild cost a 100 ms stall, so a disappearance has to persist
// before it counts. Reappearing inside the window is free.
const INTERSECTION_HIDE_DEBOUNCE_MS = 250;
const MAX_SYNTHETIC_RETAINED_BYTES = 64 * 1024;
const WEBGL_RECOVERY_COOLDOWN_MS = 30_000;
const controllers = new Map<string, TerminalPaneController>();
const terminals = new Set<TerminalAdapter>();
const fitAddons = new Set<FitAddonAdapter>();
const webglAddons = new Set<WebglAddonAdapter>();
const resizeObservers = new Set<ObserverAdapter>();
const intersectionObservers = new Set<ObserverAdapter>();
const timers = new Set<OwnedTimer>();
const syntheticEncoder = new TextEncoder();

export interface TerminalPaneResourceSnapshot {
  paneControllers: number;
  terminals: number;
  fitAddons: number;
  webglAddons: number;
  resizeObservers: number;
  intersectionObservers: number;
  timers: number;
}

export function snapshotTerminalPaneResources(): TerminalPaneResourceSnapshot {
  return {
    paneControllers: controllers.size,
    terminals: terminals.size,
    fitAddons: fitAddons.size,
    webglAddons: webglAddons.size,
    resizeObservers: resizeObservers.size,
    intersectionObservers: intersectionObservers.size,
    timers: timers.size,
  };
}

function boundedByteSuffix(bytes: Uint8Array, limit: number): Uint8Array {
  if (limit <= 0 || bytes.byteLength === 0) return new Uint8Array();
  if (bytes.byteLength <= limit) return bytes.slice();
  let start = bytes.byteLength - limit;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.slice(start);
}

function syntheticBytes(data: string | Uint8Array, limit: number): Uint8Array {
  if (limit <= 0) return new Uint8Array();
  if (typeof data !== 'string') return boundedByteSuffix(data, limit);
  const tail = data.length > limit ? data.slice(-limit) : data;
  return boundedByteSuffix(syntheticEncoder.encode(tail), limit);
}

function coalescedSyntheticBytes(
  previous: Uint8Array | null,
  next: Uint8Array,
  limit: number,
): Uint8Array {
  if (!previous || previous.byteLength === 0) return boundedByteSuffix(next, limit);
  if (next.byteLength >= limit) return boundedByteSuffix(next, limit);
  const previousTail = boundedByteSuffix(previous, limit - next.byteLength);
  const combined = new Uint8Array(previousTail.byteLength + next.byteLength);
  combined.set(previousTail);
  combined.set(next, previousTail.byteLength);
  return combined;
}

function globalConstructor<T>(name: string): T | undefined {
  return (globalThis as Record<string, unknown>)[name] as T | undefined;
}

function defaultTerminalFactory(options: Record<string, unknown>): TerminalAdapter {
  const Terminal = globalConstructor<new (terminalOptions: Record<string, unknown>) => TerminalAdapter>(
    'Terminal',
  );
  if (!Terminal) throw new Error('xterm Terminal is unavailable');
  return new Terminal(options);
}

export function measuredColumns(width: number, cell: number, reserved: number): number | null {
  if (![width, cell, reserved].every(Number.isFinite) || cell <= 0 || reserved < 0 ||
      width - reserved < 2 * cell) return null;
  return Math.floor((width - reserved) / cell + 1e-9);
}

// Both vendored renderers round the complete canvas to whole CSS pixels.
// Dividing the previous rounded canvas by its column count compounds that
// rounding error when a narrow pane becomes wide.
export function canvasColumns(width: number, cell: number, reserved: number): number | null {
  if (measuredColumns(width, cell, reserved) === null) return null;
  const available = width - reserved;
  const lower = Math.floor(available / cell);
  if (Math.round(lower * cell) > available) return lower > 2 ? lower - 1 : null;
  return Math.round((lower + 1) * cell) <= available ? lower + 1 : lower;
}

// FitAddon divides by the previous rounded canvas per row. At 833px,
// 833 / (833 / 45) floors to 44, then the next fit returns 45.
function canvasRows(terminal: TerminalAdapter, fallback: number): number {
  const root = terminal.element;
  const view = root?.ownerDocument.defaultView;
  const scale = view?.devicePixelRatio;
  const device = terminal._core?._renderService?.dimensions?.device?.cell?.height;
  if (!root || !view || !scale || !device) return fallback;
  const screen = root.querySelector('.xterm-screen')?.getBoundingClientRect().height;
  // The xterm root can shrink-wrap its current grid. Fit its host instead.
  const height = root.parentElement?.getBoundingClientRect().height;
  if (!height || !screen || Math.abs(device / scale * terminal.rows - screen) > 0.51) return fallback;
  const style = view.getComputedStyle(root);
  const available = height - parseFloat(style.paddingTop ?? '0') - parseFloat(style.paddingBottom ?? '0');
  return canvasColumns(available, device / scale, 0) ?? fallback;
}

export function fitTerminal(terminal: TerminalAdapter, addon: FitAddonAdapter): void {
  // xterm 6 leaves the empty alternate buffer's capacity at its previous
  // height on shrink. Once filled it can acquire a scroll offset even though
  // alternate screens have no history. A subsequent grow can then leave
  // fewer lines than rows, stalling the parser and its write callback.
  // Reconcile only that stale capacity at the current grid, before fitting.
  // Never touch a no-op refit. An internal resize resets scrolling margins.
  const proposed = addon.proposeDimensions?.();
  const rows = proposed && canvasRows(terminal, proposed.rows);
  const alt = terminal._core?._bufferService?.buffers?.alt;
  if (rows && rows > terminal.rows && alt?.lines && alt.ybase > 0 && alt.lines.maxLength > terminal.rows &&
      alt.lines.length === terminal.rows + alt.ybase && typeof alt.resize === 'function') {
    alt.resize(terminal.cols, terminal.rows);
  }
  const root = terminal.element;
  const screen = root?.querySelector('.xterm-screen');
  const scrollbar = root?.querySelector('.scrollbar.vertical');
  if (!root || !screen || !scrollbar || !terminal.resize || !rows) return addon.fit();
  const style = root.ownerDocument.defaultView?.getComputedStyle(root);
  if (!style) return addon.fit();
  const width = root.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const track = scrollbar.getBoundingClientRect().width;
  const ruler = root.querySelector('.xterm-decoration-overview-ruler')?.getBoundingClientRect().width ?? 0;
  // A faded scroll track still needs space when scrollback becomes active.
  if (!(track > 0)) return addon.fit();
  const cell = screen.getBoundingClientRect().width / terminal.cols;
  const deviceCell = terminal._core?._renderService?.dimensions?.device?.cell?.width;
  const scale = root.ownerDocument.defaultView?.devicePixelRatio;
  const reserved = Math.max(track, ruler);
  const cols = deviceCell && scale && Math.abs(deviceCell / scale * terminal.cols - screen.getBoundingClientRect().width) <= 0.51
    ? canvasColumns(width, deviceCell / scale, reserved)
    : measuredColumns(width, cell, reserved);
  if (cols === null) return addon.fit();
  if (cols !== terminal.cols || rows !== terminal.rows) terminal.resize(cols, rows);
}

function defaultFitAddonFactory(): FitAddonAdapter | null {
  const namespace = globalConstructor<{ FitAddon?: new () => FitAddonAdapter }>('FitAddon');
  return namespace?.FitAddon ? new namespace.FitAddon() : null;
}

function defaultWebglAddonFactory(): WebglAddonAdapter | null {
  const namespace = globalConstructor<{ WebglAddon?: new () => WebglAddonAdapter }>('WebglAddon');
  return namespace?.WebglAddon ? new namespace.WebglAddon() : null;
}

function defaultPtyFactory(options: PtyClientOptions): TerminalPanePtyClient {
  const client = createPtyClient(options);
  return {
    ...client,
    receive: routePtyBatch,
  };
}

function defaultResizeObserverFactory(callback: () => void): ObserverAdapter | null {
  const Observer = globalConstructor<new (listener: () => void) => ObserverAdapter>('ResizeObserver');
  return Observer ? new Observer(callback) : null;
}

function defaultIntersectionObserverFactory(
  callback: (entries: Array<{ isIntersecting: boolean }>) => void,
): ObserverAdapter | null {
  const Observer = globalConstructor<
    new (listener: (entries: Array<{ isIntersecting: boolean }>) => void) => ObserverAdapter
  >('IntersectionObserver');
  return Observer ? new Observer(callback) : null;
}

function defaultDocumentTarget(): VisibilityDocument | null {
  return globalConstructor<VisibilityDocument>('document') ?? null;
}

function defaultVisibility(target: VisibilityDocument | null): VisibilityState {
  return {
    documentVisible: !target?.hidden && target?.visibilityState !== 'hidden',
    paneVisible: true,
    intersecting: true,
  };
}

function isEffectivelyVisible(state: VisibilityState): boolean {
  return state.documentVisible && state.paneVisible && state.intersecting;
}

function disposeOnce(disposable: TerminalDisposable | null | undefined): boolean {
  try {
    disposable?.dispose();
    return true;
  } catch {
    // Disposal is best-effort so one addon cannot strand the rest of the pane.
    return false;
  }
}

function disposeTracked<T extends TerminalDisposable>(
  resources: Set<T>,
  disposable: T | null | undefined,
): void {
  if (!disposable) return;
  if (disposeOnce(disposable)) resources.delete(disposable);
}

// tmux 3.8 treats DA1, DA2 and DECRPM replies arriving after its five-second
// startup timer as keystrokes. A hidden pane or a busy input lane can outlast
// that timer. Consume the probes at the parser, never filter onData (which
// also carries the user's typing and paste). The theme prelude and ordered
// queries below follow tty_start_tty and tty_send_requests in tmux 3.6–3.8.
function watchTmuxStartup(parser: NonNullable<TerminalAdapter['parser']>, current: () => boolean) {
  let stage = 0;
  let remaining = 4096;
  const probe = (index: number, param: number, consume = false) =>
    (params: (number | number[])[]) => {
      if (!current() || stage < 0) return false;
      if (index === 0 && params[0] !== 2031) return false; // unrelated private modes
      if (stage !== index || params.length !== 1 || params[0] !== param) {
        stage = -1;
        return false;
      }
      stage = index === 5 ? -1 : stage + 1;
      return consume;
    };
  const finish = () => {
    if (current()) stage = -1;
    return false;
  };
  const hooks = [
    parser.registerCsiHandler({ prefix: '?', final: 'h' }, probe(0, 2031)),
    parser.registerCsiHandler({ prefix: '?', final: 'n' }, probe(1, 996)),
    parser.registerCsiHandler({ final: 'c' }, probe(2, 0, true)),
    parser.registerCsiHandler({ prefix: '>', final: 'c' }, probe(3, 0, true)),
    parser.registerCsiHandler({ prefix: '>', final: 'q' }, probe(4, 0)),
    parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, probe(5, 2026, true)),
    // 3.6 and 3.7 proceed straight to colour queries without probing sync.
    parser.registerOscHandler(10, finish),
    parser.registerOscHandler(11, finish),
  ];
  return {
    get remaining() { return remaining; },
    finish,
    finished(bytes: number) {
      remaining -= bytes;
      return stage < 0 || remaining <= 0;
    },
    dispose() {
      for (const hook of hooks) disposeOnce(hook);
    },
  };
}

export function createTerminalPaneController(
  options: TerminalPaneControllerOptions,
): TerminalPaneController {
  const existing = controllers.get(options.paneId);
  if (existing && existing.rendererSnapshot().state !== 'disposed') return existing;

  const documentTarget = options.documentTarget === undefined
    ? defaultDocumentTarget()
    : options.documentTarget;
  let visibility = options.initialVisibility ?? defaultVisibility(documentTarget);
  let rendererState: RendererState = 'initializing';
  let rendererFallbackReason: RendererFallbackReason | null = null;
  let disposed = false;
  let fitPending = true;
  let writeInProgress = false;
  let hiddenTimer: OwnedTimer | null = null;
  let intersectionHideTimer: OwnedTimer | null = null;
  let lastHiddenDrainAt = isEffectivelyVisible(visibility)
    ? Number.NEGATIVE_INFINITY
    : (options.now ?? Date.now)();
  type Grid = { cols: number; rows: number; generation: number | null };
  let lastSentDimensions: Grid | null = null;
  let pendingDimensions: Grid | null = null;
  let retriedGrid: Grid | null = null;
  let resizeFlight: Promise<void> | null = null;
  const ptyWrites: QueuedWrite[] = [];
  let syntheticWrite: QueuedWrite | null = null;
  let activeWrite: QueuedWrite | null = null;
  let parserGeneration: number | undefined;
  let startup: ReturnType<typeof watchTmuxStartup> | undefined;
  const registrations: TerminalDisposable[] = [];
  const framePrefix = `terminal-pane:${options.paneId}:`;
  const renderKey = `${framePrefix}render`;
  const webglRecoveryKey = `${framePrefix}webgl-recover`;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  const reportError = options.reportError ?? ((error, operation) => {
    console.warn(`terminal pane ${options.paneId} ${operation} failed`, error);
  });

  function scheduleOwnedTimer(callback: () => void, delay: number): OwnedTimer {
    const timer = {
      active: true,
      handle: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    timer.handle = setTimer(() => {
      timer.active = false;
      timers.delete(timer);
      callback();
    }, delay);
    timers.add(timer);
    return timer;
  }

  function clearOwnedTimer(timer: OwnedTimer): void {
    if (!timer.active) return;
    try {
      clearTimer(timer.handle);
      timer.active = false;
      timers.delete(timer);
    } catch {
      // Keep failed cancellation visible in the runtime resource snapshot.
    }
  }

  const terminal = (options.terminalFactory ?? defaultTerminalFactory)({
    scrollback: 10_000,
    ...options.terminalOptions,
  });
  terminals.add(terminal);
  let fitAddon: FitAddonAdapter | null = null;
  try {
    fitAddon = (options.fitAddonFactory ?? defaultFitAddonFactory)(terminal);
    if (fitAddon) {
      fitAddons.add(fitAddon);
      terminal.loadAddon(fitAddon);
    }
    terminal.open(options.container);
  } catch (error) {
    disposeTracked(fitAddons, fitAddon);
    disposeTracked(terminals, terminal);
    throw error;
  }

  let webglAddon: WebglAddonAdapter | null = null;
  let webglContextLossRegistration: TerminalDisposable | null = null;
  let lastSuccessfulRecoveryAt: number | null = null;

  function releaseWebglAddon(): void {
    const registration = webglContextLossRegistration;
    const addon = webglAddon;
    webglContextLossRegistration = null;
    webglAddon = null;
    disposeOnce(registration);
    disposeTracked(webglAddons, addon);
  }

  function setRendererFallback(reason: RendererFallbackReason): void {
    if (disposed) return;
    rendererState = 'fallback';
    rendererFallbackReason = reason;
    if (reason === 'webgl_recovery_failed' || reason === 'webgl_recovery_cooldown') {
      fitPending = true;
      if (canFit()) scheduleVisibleDelivery();
    }
  }

  function disposeWebglRecoveryAttempt(
    addon: WebglAddonAdapter | null,
    contextLossRegistration: TerminalDisposable | null,
  ): void {
    disposeOnce(contextLossRegistration);
    disposeTracked(webglAddons, addon);
  }

  function recoverWebgl(): void {
    if (disposed || rendererState !== 'recovering' || !canFit()) return;
    let addon: WebglAddonAdapter | null = null;
    let contextLossRegistration: TerminalDisposable | null = null;
    try {
      addon = (options.webglAddonFactory ?? defaultWebglAddonFactory)();
      if (addon) webglAddons.add(addon);
      if (disposed) {
        disposeWebglRecoveryAttempt(addon, contextLossRegistration);
        return;
      }
      if (!addon) {
        setRendererFallback('webgl_recovery_failed');
        return;
      }
      const recoveredAddon = addon;
      terminal.loadAddon(recoveredAddon);
      if (disposed) {
        disposeWebglRecoveryAttempt(recoveredAddon, contextLossRegistration);
        return;
      }
      contextLossRegistration = recoveredAddon.onContextLoss?.(
        () => handleWebglContextLoss(recoveredAddon),
      ) ?? null;
      if (disposed) {
        disposeWebglRecoveryAttempt(recoveredAddon, contextLossRegistration);
        return;
      }
      const recoveredAt = now();
      if (disposed) {
        disposeWebglRecoveryAttempt(recoveredAddon, contextLossRegistration);
        return;
      }
      webglAddon = recoveredAddon;
      webglContextLossRegistration = contextLossRegistration;
      rendererState = 'webgl';
      rendererFallbackReason = null;
      lastSuccessfulRecoveryAt = recoveredAt;
      fitPending = true;
      scheduleVisibleDelivery();
    } catch (error) {
      disposeWebglRecoveryAttempt(addon, contextLossRegistration);
      setRendererFallback('webgl_recovery_failed');
      reportError(error, 'WebGL recovery');
    }
  }

  function scheduleWebglRecovery(): void {
    if (disposed || rendererState !== 'recovering' || !canFit()) return;
    options.frameScheduler.schedule(webglRecoveryKey, recoverWebgl);
  }

  function handleWebglContextLoss(failedAddon: WebglAddonAdapter): void {
    if (disposed || webglAddon !== failedAddon) return;
    const recoveredInsideCooldown = lastSuccessfulRecoveryAt != null &&
      now() - lastSuccessfulRecoveryAt < WEBGL_RECOVERY_COOLDOWN_MS;
    if (disposed) return;
    releaseWebglAddon();
    if (disposed) return;
    if (recoveredInsideCooldown) {
      setRendererFallback('webgl_recovery_cooldown');
      return;
    }
    rendererState = 'recovering';
    rendererFallbackReason = null;
    scheduleWebglRecovery();
  }

  try {
    webglAddon = (options.webglAddonFactory ?? defaultWebglAddonFactory)();
    if (webglAddon) {
      webglAddons.add(webglAddon);
      terminal.loadAddon(webglAddon);
      const initialAddon = webglAddon;
      webglContextLossRegistration = initialAddon.onContextLoss?.(
        () => handleWebglContextLoss(initialAddon),
      ) ?? null;
      rendererState = 'webgl';
    } else {
      setRendererFallback('webgl_unavailable');
    }
  } catch (error) {
    releaseWebglAddon();
    setRendererFallback('webgl_setup_failed');
    reportError(error, 'WebGL setup');
  }

  registrations.push(terminal.onData((data) => options.onData?.(data)));
  if (terminal.onBell && options.onBell) {
    registrations.push(terminal.onBell(options.onBell));
  }
  const linkRegistration = options.registerLinks?.(terminal, options.container);
  if (linkRegistration) registrations.push(linkRegistration);

  function clearHiddenTimer(): void {
    if (hiddenTimer == null) return;
    clearOwnedTimer(hiddenTimer);
    hiddenTimer = null;
  }

  function clearIntersectionHideTimer(): void {
    if (intersectionHideTimer == null) return;
    clearOwnedTimer(intersectionHideTimer);
    intersectionHideTimer = null;
  }

  function canFit(): boolean {
    return isEffectivelyVisible(visibility) &&
      options.container.isConnected &&
      options.container.clientWidth > 0 &&
      options.container.clientHeight > 0;
  }

  function sendPendingResize(): void {
    if (disposed || resizeFlight || !pendingDimensions) return;
    const dimensions = pendingDimensions;
    pendingDimensions = null;
    const nativeGeneration = ptyClient.currentPtyGeneration?.() ?? null;
    if (nativeGeneration !== dimensions.generation || !canFit()) {
      fitPending = true;
      if (canFit()) scheduleVisibleDelivery();
      return;
    }
    if (
      lastSentDimensions?.generation === nativeGeneration &&
      lastSentDimensions.cols === dimensions.cols &&
      lastSentDimensions.rows === dimensions.rows
    ) {
      return;
    }
    const resizeArgs: Record<string, unknown> = {
      threadId: options.threadId,
      thread_id: options.threadId,
      cols: dimensions.cols,
      rows: dimensions.rows,
    };
    if (nativeGeneration !== null) resizeArgs.generation = nativeGeneration;
    const flight = options.invoke('pty_resize', {
      ...resizeArgs,
    }).then(() => {
      if (
        !disposed &&
        (ptyClient.currentPtyGeneration?.() ?? null) === nativeGeneration
      ) {
        lastSentDimensions = dimensions;
        retriedGrid = null;
      }
    }).catch((error) => {
      reportError(error, 'PTY resize');
      // Retry only a bound resize, once, by measuring the latest visible grid.
      // A queued replacement takes priority. Never replay terminal input.
      if (disposed || pendingDimensions || nativeGeneration === null ||
          ptyClient.currentPtyGeneration?.() !== nativeGeneration || !canFit()) return;
      if (retriedGrid?.generation === nativeGeneration &&
          retriedGrid.cols === dimensions.cols && retriedGrid.rows === dimensions.rows) return;
      retriedGrid = dimensions;
      fitPending = true;
      scheduleVisibleDelivery();
    }).then(() => undefined).finally(() => {
      if (resizeFlight === flight) resizeFlight = null;
      if (!disposed && pendingDimensions) sendPendingResize();
    });
    resizeFlight = flight;
  }

  function fitIfPossible(): void {
    if (!fitPending || !fitAddon || !canFit()) return;
    try {
      fitTerminal(terminal, fitAddon);
      // Cleared only once a fit has actually landed: a throw here used to leave
      // the pane permanently unfitted at whatever size it happened to hold.
      fitPending = false;
      // An in-flight resize may supersede the last acknowledgment. Always
      // replace the queued grid, even when the user returned to that old size.
      pendingDimensions = {
        cols: terminal.cols,
        rows: terminal.rows,
        generation: ptyClient.currentPtyGeneration?.() ?? null,
      };
      sendPendingResize();
    } catch (error) {
      reportError(error, 'fit');
    }
  }

  function endStartup(): void {
    startup?.dispose();
    startup = undefined;
  }

  function completeWrite(write: QueuedWrite): void {
    if (!writeInProgress || activeWrite !== write) return;
    if (write.generation !== undefined && write.generation === ptyClient.currentPtyGeneration?.() &&
        startup?.finished(write.data.byteLength)) {
      endStartup();
    }
    activeWrite = null;
    writeInProgress = false;
    write.complete();
    if (disposed) return;
    scheduleDelivery();
  }

  function deliverNextWrite(hidden: boolean): void {
    if (disposed || writeInProgress) return;
    const write = ptyWrites.shift() ?? syntheticWrite;
    if (!write) return;
    if (write === syntheticWrite) syntheticWrite = null;
    activeWrite = write;
    writeInProgress = true;
    if (hidden) lastHiddenDrainAt = now();
    try {
      // Old output can remain queued across reattachment. Fence the parser
      // in delivery order, not when the replacement starts. A renderer-only
      // CAN cancels unfinished control strings, and its byte form also clears
      // an incomplete UTF-8 character. Keep the existing screen and history.
      const generation = write.generation ?? ptyClient.currentPtyGeneration?.();
      if (generation != null) {
        if (parserGeneration !== undefined && parserGeneration !== generation && terminal.parser) {
          terminal.write(Uint8Array.of(0x18));
        }
        parserGeneration = generation;
      }
      // xterm parses a whole write before its callback. End the probe window
      // at the byte boundary even when a native batch straddles it. Both
      // views go to the same parser in order, with one completion and ack.
      const guard = write.generation !== undefined && write.generation === ptyClient.currentPtyGeneration?.()
        ? startup : undefined;
      const limit = guard?.remaining ?? write.data.length;
      if (guard && write.data.length > limit) {
        terminal.write(write.data.subarray(0, limit), guard.finish);
        terminal.write(write.data.subarray(limit), () => completeWrite(write));
      } else {
        terminal.write(write.data, () => completeWrite(write));
      }
    } catch (error) {
      const shouldComplete = writeInProgress && activeWrite === write;
      activeWrite = null;
      writeInProgress = false;
      ptyWrites.length = 0;
      syntheticWrite = null;
      ptyClient.stopPtyDelivery();
      endStartup();
      if (shouldComplete) {
        try {
          write.complete();
        } catch (completionError) {
          reportError(completionError, 'write completion');
        }
      }
      reportError(error, 'write');
    }
  }

  function hasQueuedWrites(): boolean {
    return ptyWrites.length > 0 || syntheticWrite != null;
  }

  function flushVisible(): void {
    if (disposed) return;
    if (!isEffectivelyVisible(visibility)) {
      scheduleHiddenDelivery();
      return;
    }
    fitIfPossible();
    deliverNextWrite(false);
  }

  function scheduleVisibleDelivery(): void {
    options.frameScheduler.schedule(renderKey, flushVisible);
  }

  function scheduleHiddenDelivery(): void {
    if (disposed || hiddenTimer != null || writeInProgress || !hasQueuedWrites()) return;
    const elapsed = now() - lastHiddenDrainAt;
    const delay = Math.max(0, HIDDEN_DRAIN_MS - elapsed);
    hiddenTimer = scheduleOwnedTimer(() => {
      hiddenTimer = null;
      if (disposed) return;
      if (isEffectivelyVisible(visibility)) {
        scheduleVisibleDelivery();
        return;
      }
      deliverNextWrite(true);
    }, delay);
  }

  function scheduleDelivery(): void {
    if (disposed || writeInProgress || !hasQueuedWrites()) return;
    if (isEffectivelyVisible(visibility)) {
      clearHiddenTimer();
      scheduleVisibleDelivery();
    } else {
      scheduleHiddenDelivery();
    }
  }

  function queuePtyWrite(data: Uint8Array, complete: () => void): void {
    if (disposed) return;
    ptyWrites.push({ source: 'pty', data, complete, generation: ptyClient.currentPtyGeneration?.() ?? undefined });
    scheduleDelivery();
  }

  function queueSyntheticWrite(
    data: string | Uint8Array,
    complete: () => void = () => undefined,
  ): void {
    if (disposed) return;
    const activeSyntheticBytes = activeWrite?.source === 'synthetic'
      ? activeWrite.data.byteLength
      : 0;
    const availableBytes = MAX_SYNTHETIC_RETAINED_BYTES - activeSyntheticBytes;
    const nextBytes = syntheticBytes(data, availableBytes);
    if (nextBytes.byteLength === 0) {
      complete();
      return;
    }
    const previous = syntheticWrite;
    syntheticWrite = {
      source: 'synthetic',
      data: coalescedSyntheticBytes(previous?.data ?? null, nextBytes, availableBytes),
      complete,
    };
    previous?.complete();
    scheduleDelivery();
  }

  const ptyClient = (options.ptyFactory ?? defaultPtyFactory)({
    threadId: options.threadId,
    invoke: options.invoke,
    visible: isEffectivelyVisible(visibility),
    write: queuePtyWrite,
  });

  // A retired PTY's output may finish parsing after its replacement starts.
  // Its terminal reports would otherwise enter the new shell via onData.
  // Guard the requests, including colour queries outside the startup batch,
  // without inspecting the user's input or changing live query responses.
  if (terminal.parser) {
    const parser = terminal.parser;
    const stale = () => activeWrite?.generation !== undefined &&
      activeWrite.generation !== ptyClient.currentPtyGeneration?.();
    registrations.push(
      parser.registerCsiHandler({ final: 'c' }, stale),
      parser.registerCsiHandler({ prefix: '>', final: 'c' }, stale),
      parser.registerCsiHandler({ final: 'n' }, stale),
      parser.registerCsiHandler({ prefix: '?', final: 'n' }, stale),
      parser.registerCsiHandler({ intermediates: '$', final: 'p' }, stale),
      parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, stale),
      parser.registerDcsHandler({ intermediates: '$', final: 'q' }, stale),
      // DECSET 1004 immediately reports focus, including in a mode list.
      parser.registerCsiHandler({ prefix: '?', final: 'h' }, params => stale() && params.includes(1004)),
      parser.registerCsiHandler({ final: 't' }, ([op]) =>
        stale() && (op === 14 || op === 16 || op === 18)),
    );
    for (const id of [4, 10, 11, 12]) {
      // OSC 10 can query multiple colours in one request (10;?;?).
      registrations.push(parser.registerOscHandler(id, data => stale() && /(^|;)\?(;|$)/.test(data)));
    }
  }

  function applyVisibility(next: VisibilityState): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    // Any authority asserting the pane intersects outranks a debounce still
    // waiting to decide that it does not.
    if (next.intersecting) clearIntersectionHideTimer();
    const wasVisible = isEffectivelyVisible(visibility);
    visibility = { ...next };
    const visibleNow = isEffectivelyVisible(visibility);
    if (!visibleNow && wasVisible) {
      lastHiddenDrainAt = now();
      options.frameScheduler.cancelPrefix(framePrefix);
      scheduleHiddenDelivery();
    } else if (visibleNow && !wasVisible) {
      clearHiddenTimer();
      fitPending = true;
      scheduleWebglRecovery();
      scheduleVisibleDelivery();
    } else if (visibleNow) {
      scheduleWebglRecovery();
      scheduleVisibleDelivery();
    }
    return ptyClient.setVisible(visibleNow);
  }

  const resizeObserver = (options.createResizeObserver ?? defaultResizeObserverFactory)(() => {
    if (disposed) return;
    fitPending = true;
    if (isEffectivelyVisible(visibility)) {
      scheduleWebglRecovery();
      scheduleVisibleDelivery();
    }
  });
  if (resizeObserver) resizeObservers.add(resizeObserver);
  resizeObserver?.observe(options.container);

  const intersectionObserver = (
    options.createIntersectionObserver ?? defaultIntersectionObserverFactory
  )((entries) => {
    const entry = entries[entries.length - 1];
    if (!entry || disposed) return;
    if (entry.isIntersecting) {
      clearIntersectionHideTimer();
      if (visibility.intersecting) return;
      void applyVisibility({ ...visibility, intersecting: true }).catch(() => {});
      return;
    }
    if (!visibility.intersecting || intersectionHideTimer != null) return;
    intersectionHideTimer = scheduleOwnedTimer(() => {
      intersectionHideTimer = null;
      if (disposed || !visibility.intersecting) return;
      void applyVisibility({ ...visibility, intersecting: false }).catch(() => {});
    }, INTERSECTION_HIDE_DEBOUNCE_MS);
  });
  if (intersectionObserver) intersectionObservers.add(intersectionObserver);
  intersectionObserver?.observe(options.container);

  const handleDocumentVisibility = () => {
    if (!documentTarget || disposed) return;
    void applyVisibility({
      ...visibility,
      documentVisible: !documentTarget.hidden && documentTarget.visibilityState !== 'hidden',
    }).catch(() => {});
  };
  documentTarget?.addEventListener('visibilitychange', handleDocumentVisibility);

  function refitActivatedPty(sync: Promise<boolean>, generation?: number): Promise<boolean> {
    // The client commits the generation before starting visibility sync. A
    // fit during launch may have reached no PTY, even if resize resolved.
    if (generation !== undefined && ptyClient.currentPtyGeneration?.() === generation) {
      controller.scheduleFit();
    }
    return sync;
  }

  const fonts = terminal.element?.ownerDocument.fonts;
  const refit = () => controller.scheduleFit();
  const controller: TerminalPaneController = {
    threadId: options.threadId,
    receive(batch) {
      if (disposed || batch.threadId !== options.threadId) return false;
      return ptyClient.receive(batch);
    },
    setVisibility: applyVisibility,
    setVisible(nextVisible) {
      return applyVisibility({ ...visibility, paneVisible: nextVisible });
    },
    scheduleFit() {
      if (disposed) return;
      fitPending = true;
      if (isEffectivelyVisible(visibility)) {
        scheduleWebglRecovery();
        scheduleVisibleDelivery();
      }
    },
    focus() {
      if (disposed || (options.isSelected && !options.isSelected())) return;
      terminal.focus();
    },
    blur() {
      if (!disposed) terminal.blur?.();
    },
    write: queueSyntheticWrite,
    tail(lines) {
      const buffer = terminal.buffer?.active;
      if (!buffer || lines <= 0) return '';
      const result: string[] = [];
      for (let row = buffer.baseY + buffer.cursorY; row >= 0 && result.length < lines; row -= 1) {
        const line = buffer.getLine(row);
        if (!line) continue;
        const text = line.translateToString(true);
        if (!text.trim() && result.length === 0) continue;
        result.push(text);
      }
      return result.reverse().join('\n');
    },
    setTheme(theme) {
      if (!disposed && terminal.options) terminal.options.theme = theme;
    },
    dimensions() {
      return { cols: terminal.cols, rows: terminal.rows };
    },
    rendererSnapshot() {
      return {
        state: rendererState,
        fallbackReason: rendererFallbackReason,
        visibility: { ...visibility },
        effectiveVisible: isEffectivelyVisible(visibility),
        queuedWrites: ptyWrites.length + (syntheticWrite ? 1 : 0),
        syntheticQueuedWrites: syntheticWrite ? 1 : 0,
        syntheticRetainedBytes:
          (activeWrite?.source === 'synthetic' ? activeWrite.data.byteLength : 0) +
          (syntheticWrite?.data.byteLength ?? 0),
        writeInProgress,
      };
    },
    compatibilityTerminal() {
      return terminal;
    },
    prepareForPtyStart: () => ptyClient.prepareForPtyStart(),
    restoreAfterFailedPtyStart: (attempt) => ptyClient.restoreAfterFailedPtyStart(attempt),
    adoptRunningPty: (attempt, generation) =>
      refitActivatedPty(ptyClient.adoptRunningPty(attempt, generation), generation),
    markPtyStarted(attempt, generation, transport) {
      const previous = ptyClient.currentPtyGeneration?.();
      const sync = ptyClient.markPtyStarted(attempt, generation);
      // The client commits the generation synchronously, before queued output
      // can be parsed. Stale launch replies must not re-arm a live generation.
      if (generation !== undefined && previous !== generation && ptyClient.currentPtyGeneration?.() === generation) {
        endStartup();
        startup = transport === 'tmux' && terminal.parser
          ? watchTmuxStartup(terminal.parser, () => activeWrite?.generation === generation)
          : undefined;
      }
      return refitActivatedPty(sync, generation);
    },
    markPtyExited(generation) {
      const exited = ptyClient.markPtyExited(generation);
      if (exited) endStartup();
      return exited;
    },
    stopPtyDelivery() {
      ptyClient.stopPtyDelivery();
      endStartup();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      endStartup();
      fonts?.removeEventListener('loadingdone', refit);
      rendererState = 'disposed';
      rendererFallbackReason = null;
      controllers.delete(options.paneId);
      options.frameScheduler.cancelPrefix(framePrefix);
      clearHiddenTimer();
      clearIntersectionHideTimer();
      ptyWrites.length = 0;
      syntheticWrite = null;
      activeWrite = null;
      writeInProgress = false;
      pendingDimensions = null;
      ptyClient.dispose();
      resizeObserver?.disconnect();
      if (resizeObserver) resizeObservers.delete(resizeObserver);
      intersectionObserver?.disconnect();
      if (intersectionObserver) intersectionObservers.delete(intersectionObserver);
      documentTarget?.removeEventListener('visibilitychange', handleDocumentVisibility);
      for (const registration of registrations.splice(0)) disposeOnce(registration);
      releaseWebglAddon();
      disposeTracked(fitAddons, fitAddon);
      disposeTracked(terminals, terminal);
    },
  };

  fonts?.addEventListener('loadingdone', refit);
  if (fonts?.status === 'loading') void fonts.ready.then(refit);
  controllers.set(options.paneId, controller);
  controller.scheduleFit();
  return controller;
}
