import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameScheduler, type FrameRequestCallback } from '../native/desktop/psyche-build-tauri/web/runtime/frame-scheduler';
import {
  createPtyClient,
  routePtyBatch,
} from '../native/desktop/psyche-build-tauri/web/runtime/pty-client';
import {
  createTerminalPaneController,
  type TerminalPaneController,
  type TerminalPaneControllerOptions,
  type TerminalPanePtyClient,
  type TerminalPanePtyFactory,
  type VisibilityState,
} from '../native/desktop/psyche-build-tauri/web/runtime/terminal-pane-controller';
import { snapshotRuntimeResources } from '../native/desktop/psyche-build-tauri/web/runtime/runtime-entry';

type Disposable = { dispose(): void };

const unavailableObserverFactories = {
  createResizeObserver: () => null,
  createIntersectionObserver: () => null,
} satisfies Pick<
  TerminalPaneControllerOptions,
  'createResizeObserver' | 'createIntersectionObserver'
>;

class FakeElement {
  isConnected = true;
  clientWidth = 640;
  clientHeight = 360;
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(name: string, listener: () => void) {
    const listeners = this.listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: () => void) {
    this.listeners.get(name)?.delete(listener);
  }
}

class FakeTerminal {
  cols = 80;
  rows = 24;
  options: Record<string, unknown>;
  opened: unknown[] = [];
  loadedAddons: unknown[] = [];
  writes: Array<{ data: string | Uint8Array; complete: () => void }> = [];
  focusCalls = 0;
  blurCalls = 0;
  disposeCalls = 0;
  registrationDisposals = 0;

  constructor(options: Record<string, unknown>, private readonly lifecycleEvents?: string[]) {
    this.options = options;
  }

  loadAddon(addon: unknown) {
    if (addon instanceof FakeWebglAddon) {
      if (addon.loadError) throw addon.loadError;
      this.lifecycleEvents?.push('webgl');
    }
    this.loadedAddons.push(addon);
  }

  open(container: unknown) {
    this.lifecycleEvents?.push('open');
    this.opened.push(container);
  }

  write(data: string | Uint8Array, complete: () => void = () => undefined) {
    this.writes.push({ data, complete });
  }

  onData(_listener: (data: string) => void): Disposable {
    return { dispose: () => { this.registrationDisposals += 1; } };
  }

  onBell(_listener: () => void): Disposable {
    return { dispose: () => { this.registrationDisposals += 1; } };
  }

  focus() { this.focusCalls += 1; }
  blur() { this.blurCalls += 1; }
  dispose() { this.disposeCalls += 1; }
}

class FakeFitAddon {
  fitCalls = 0;
  disposeCalls = 0;
  nextSize: { cols: number; rows: number } | null = null;

  constructor(private readonly term: FakeTerminal, private readonly events?: string[]) {}

  fit() {
    this.fitCalls += 1;
    this.events?.push('fit');
    if (this.nextSize) {
      this.term.cols = this.nextSize.cols;
      this.term.rows = this.nextSize.rows;
    }
  }

  dispose() { this.disposeCalls += 1; }
}

class FakeWebglAddon {
  disposeCalls = 0;
  contextLossDisposals = 0;
  private contextLossListener: (() => void) | null = null;

  constructor(readonly loadError: Error | null = null) {}

  onContextLoss(listener: () => void): Disposable {
    this.contextLossListener = listener;
    return {
      dispose: () => {
        this.contextLossDisposals += 1;
        if (this.contextLossListener === listener) this.contextLossListener = null;
      },
    };
  }

  loseContext() { this.contextLossListener?.(); }

  dispose() { this.disposeCalls += 1; }
}

function frameQueue() {
  const queued: FrameRequestCallback[] = [];
  return {
    queued,
    requestFrame(callback: FrameRequestCallback) {
      queued.push(callback);
      return queued.length;
    },
    flush(timestamp = 16) {
      queued.shift()?.(timestamp);
    },
  };
}

function batch(threadId: string, sequence: number, bytes: number[]) {
  return { threadId, sequence, bytesBase64: Buffer.from(bytes).toString('base64'), byteCount: bytes.length };
}

const visible: VisibilityState = {
  documentVisible: true,
  paneVisible: true,
  intersecting: true,
};

const controllers: TerminalPaneController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.useRealTimers();
});

function createHarness(
  paneId: string,
  options: {
    scheduler?: FrameScheduler;
    frames?: ReturnType<typeof frameQueue>;
    visibility?: VisibilityState;
    selected?: () => boolean;
    events?: string[];
    lifecycleEvents?: string[];
    ptyFactory?: TerminalPanePtyFactory;
    webglFactory?: () => FakeWebglAddon | null;
    reportError?: (error: unknown, operation: string) => void;
    now?: () => number;
  } = {},
) {
  const frames = options.frames ?? frameQueue();
  const scheduler = options.scheduler ?? new FrameScheduler(frames.requestFrame);
  const element = new FakeElement();
  const terminals: FakeTerminal[] = [];
  const fits: FakeFitAddon[] = [];
  const webgls: FakeWebglAddon[] = [];
  const invoke = vi.fn(async (_command: string, _args: Record<string, unknown>) => undefined);
  const observerDisposals: string[] = [];
  const controller = createTerminalPaneController({
    paneId,
    threadId: paneId,
    container: element,
    frameScheduler: scheduler,
    invoke,
    initialVisibility: options.visibility ?? visible,
    isSelected: options.selected,
    terminalFactory: (terminalOptions) => {
      const terminal = new FakeTerminal(terminalOptions, options.lifecycleEvents);
      const originalWrite = terminal.write.bind(terminal);
      terminal.write = (data, complete = () => undefined) => {
        options.events?.push('write');
        originalWrite(data, complete);
      };
      terminals.push(terminal);
      return terminal;
    },
    fitAddonFactory: (terminal) => {
      const fit = new FakeFitAddon(terminal as unknown as FakeTerminal, options.events);
      fits.push(fit);
      return fit;
    },
    webglAddonFactory: options.webglFactory ?? (() => {
      const webgl = new FakeWebglAddon();
      webgls.push(webgl);
      return webgl;
    }),
    ptyFactory: options.ptyFactory,
    createResizeObserver: () => ({
      observe: () => undefined,
      disconnect: () => { observerDisposals.push('resize'); },
    }),
    createIntersectionObserver: () => ({
      observe: () => undefined,
      disconnect: () => { observerDisposals.push('intersection'); },
    }),
    onData: () => undefined,
    onBell: () => undefined,
    reportError: options.reportError,
    now: options.now,
  });
  controllers.push(controller);
  return { controller, element, terminals, fits, webgls, frames, scheduler, invoke, observerDisposals };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('TerminalPaneController lifecycle', () => {
  it('creates one terminal lifecycle per pane and isolates disposal', () => {
    const first = createHarness('pane-one');
    const duplicate = createTerminalPaneController({
      paneId: 'pane-one',
      threadId: 'pane-one',
      container: first.element,
      frameScheduler: first.scheduler,
      invoke: first.invoke,
      terminalFactory: () => { throw new Error('must not create a duplicate terminal'); },
    });
    const second = createHarness('pane-two');

    expect(duplicate).toBe(first.controller);
    expect(first.terminals).toHaveLength(1);
    expect(second.terminals).toHaveLength(1);

    first.controller.dispose();
    expect(first.controller.rendererSnapshot().state).toBe('disposed');
    expect(second.controller.rendererSnapshot().state).toBe('webgl');
    expect(second.terminals[0].disposeCalls).toBe(0);
  });

  it('coalesces visible delivery per frame and preserves write completion ordering', async () => {
    const harness = createHarness('visible-output');
    expect(harness.controller.receive(batch('visible-output', 1, [1, 2]))).toBe(true);
    expect(harness.controller.receive(batch('visible-output', 2, [3, 4]))).toBe(true);
    expect(harness.frames.queued).toHaveLength(1);
    expect(harness.terminals[0].writes).toHaveLength(0);

    harness.frames.flush();
    expect(harness.terminals[0].writes.map((write) => Array.from(write.data as Uint8Array)))
      .toEqual([[1, 2]]);
    expect(harness.invoke.mock.calls.some(([command]) => command === 'pty_ack')).toBe(false);

    harness.terminals[0].writes[0].complete();
    await flushPromises();
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'pty_ack')).toHaveLength(1);
    expect(harness.frames.queued).toHaveLength(1);
    harness.frames.flush(32);
    expect(harness.terminals[0].writes.map((write) => Array.from(write.data as Uint8Array)))
      .toEqual([[1, 2], [3, 4]]);
  });

  it('releases a failed terminal write gate exactly once without acknowledging it', async () => {
    const completions: Array<ReturnType<typeof vi.fn<() => void>>> = [];
    const ptyFactory: TerminalPanePtyFactory = (options) => {
      const client = createPtyClient({
        ...options,
        write(data, complete) {
          const trackedComplete = vi.fn(complete);
          completions.push(trackedComplete);
          options.write(data, trackedComplete);
        },
      });
      return { ...client, receive: routePtyBatch };
    };
    const reportError = vi.fn();
    const harness = createHarness('write-throw', { ptyFactory, reportError });
    const terminal = harness.terminals[0];
    const originalWrite = terminal.write.bind(terminal);
    let attempts = 0;
    terminal.write = (data, complete = () => undefined) => {
      attempts += 1;
      if (attempts === 1) throw new Error('xterm write failed');
      originalWrite(data, complete);
    };

    expect(harness.controller.receive(batch('write-throw', 1, [1]))).toBe(true);
    harness.frames.flush();

    expect(completions[0]).toHaveBeenCalledTimes(1);
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'pty_ack')).toHaveLength(0);
    expect(harness.controller.receive(batch('write-throw', 2, [2]))).toBe(false);
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), 'write');

    const startAttempt = harness.controller.prepareForPtyStart();
    await harness.controller.markPtyStarted(startAttempt);
    expect(harness.controller.receive(batch('write-throw', 1, [3]))).toBe(true);
    harness.frames.flush(32);

    expect(attempts).toBe(2);
    expect(Array.from(terminal.writes[0].data as Uint8Array)).toEqual([3]);
    expect(completions[0]).toHaveBeenCalledTimes(1);
    expect(completions[1]).not.toHaveBeenCalled();
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'pty_ack')).toHaveLength(0);
  });

  it('bounds repeated synthetic writes to one retained payload', () => {
    const harness = createHarness('synthetic-bound');
    const chunk = 'x'.repeat(4096);
    let completed = 0;

    harness.controller.write(chunk);
    harness.frames.flush();
    for (let index = 0; index < 100; index += 1) {
      harness.controller.write(`${index}:${chunk}`, () => { completed += 1; });
    }

    const snapshot = harness.controller.rendererSnapshot();
    expect(snapshot.syntheticQueuedWrites).toBe(1);
    expect(snapshot.syntheticRetainedBytes).toBeLessThanOrEqual(64 * 1024);
    expect(snapshot.queuedWrites).toBe(1);
    expect(completed).toBe(99);
  });

  it('keeps raw PTY batches lossless and ahead of coalesced synthetic output', async () => {
    const harness = createHarness('raw-priority');
    expect(harness.controller.receive(batch('raw-priority', 1, [1, 2]))).toBe(true);
    expect(harness.controller.receive(batch('raw-priority', 2, [3, 4]))).toBe(true);
    expect(harness.controller.receive(batch('raw-priority', 3, [5, 6]))).toBe(false);

    harness.frames.flush();
    for (let index = 0; index < 100; index += 1) {
      harness.controller.write(`status-${index}\r\n`);
    }

    harness.terminals[0].writes[0].complete();
    await flushPromises();
    harness.frames.flush(32);
    expect(Array.from(harness.terminals[0].writes[1].data as Uint8Array)).toEqual([3, 4]);

    harness.terminals[0].writes[1].complete();
    await flushPromises();
    harness.frames.flush(48);
    expect(new TextDecoder().decode(harness.terminals[0].writes[2].data as Uint8Array))
      .toContain('status-99');
    expect(harness.terminals[0].writes.slice(0, 2).map((write) =>
      Array.from(write.data as Uint8Array))).toEqual([[1, 2], [3, 4]]);
  });

  it('parses hidden output no faster than every 100ms without fitting or refreshing', async () => {
    vi.useFakeTimers();
    const harness = createHarness('hidden-output', {
      visibility: { ...visible, paneVisible: false },
    });
    harness.controller.receive(batch('hidden-output', 1, [1]));
    harness.controller.receive(batch('hidden-output', 2, [2]));

    await vi.advanceTimersByTimeAsync(99);
    expect(harness.terminals[0].writes).toHaveLength(0);
    expect(harness.fits[0].fitCalls).toBe(0);
    expect(harness.frames.queued).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(harness.terminals[0].writes).toHaveLength(1);
    harness.terminals[0].writes[0].complete();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(99);
    expect(harness.terminals[0].writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.terminals[0].writes).toHaveLength(2);
    expect(harness.fits[0].fitCalls).toBe(0);
  });

  it('fits exactly once before the next visible write after visibility is restored', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const harness = createHarness('restore-output', {
      visibility: { ...visible, intersecting: false },
      events,
    });
    harness.controller.receive(batch('restore-output', 1, [9]));
    await vi.advanceTimersByTimeAsync(50);

    await harness.controller.setVisibility(visible);
    expect(harness.frames.queued).toHaveLength(1);
    harness.frames.flush();

    expect(events).toEqual(['fit', 'write']);
    expect(harness.fits[0].fitCalls).toBe(1);
    expect(harness.terminals[0].writes).toHaveLength(1);
  });

  it.each(['markPtyStarted', 'adoptRunningPty'] as const)(
    'sends the current grid to the new generation after a resize during %s',
    async activate => {
      const { controller, frames, fits, invoke } = createHarness('resize-' + activate);
      frames.flush();
      await flushPromises();
      const attempt = controller.prepareForPtyStart();
      // Native launch captured the first grid. A fit while awaiting its reply
      // cannot resize the new PTY yet, even if the invocation resolves.
      fits[0].nextSize = { cols: 105, rows: 31 };
      controller.scheduleFit();
      frames.flush();
      await flushPromises();
      await controller[activate](attempt, 5);
      frames.flush();
      await flushPromises();
      const bound = invoke.mock.calls.filter(([cmd, args]) => cmd === 'pty_resize' && args.generation === 5);
      expect(bound).toHaveLength(1);
      expect(bound[0][1]).toMatchObject({ cols: 105, rows: 31 });
    },
  );

  it('retries a rejected bound resize once and stops after a second rejection', async () => {
    const { controller, frames, fits, invoke } = createHarness('resize-retry', { reportError: vi.fn() });
    await controller.markPtyStarted(controller.prepareForPtyStart(), 5);
    frames.flush();
    await flushPromises();
    invoke.mockClear();
    invoke.mockRejectedValue(new Error('busy'));
    fits[0].nextSize = { cols: 104, rows: 30 };
    controller.scheduleFit();
    for (let i = 0; i < 6; i++) {
      frames.flush();
      await flushPromises();
    }
    expect(invoke.mock.calls.map(([name, args]) => [name, args.generation, args.cols]))
      .toEqual([['pty_resize', 5, 104], ['pty_resize', 5, 104]]);
  });

  it('settles back to the acknowledged grid while a different resize is in flight', async () => {
    const { controller, frames, fits, invoke } = createHarness('resize-return');
    function fit(cols: number) {
      fits[0].nextSize = { cols, rows: 30 };
      controller.scheduleFit();
      frames.flush();
    }
    fit(90);
    await flushPromises();
    let finish!: () => void;
    invoke.mockImplementationOnce(() => new Promise<undefined>(resolve => {
      finish = () => resolve(undefined);
    }));
    fit(120);
    fit(105);
    fit(90);
    finish();
    await flushPromises();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_resize').map(([, args]) => args.cols))
      .toEqual([90, 120, 90]);
  });

  it('fits and resizes only while visible, connected, and measurably sized', async () => {
    const harness = createHarness('fit-guards');
    harness.element.clientWidth = 0;
    harness.controller.scheduleFit();
    harness.frames.flush();
    expect(harness.fits[0].fitCalls).toBe(0);

    harness.element.clientWidth = 640;
    harness.element.isConnected = false;
    harness.controller.scheduleFit();
    harness.frames.flush(32);
    expect(harness.fits[0].fitCalls).toBe(0);

    harness.element.isConnected = true;
    harness.fits[0].nextSize = { cols: 90, rows: 30 };
    harness.controller.scheduleFit();
    harness.controller.scheduleFit();
    expect(harness.frames.queued).toHaveLength(1);
    harness.frames.flush(48);
    await flushPromises();
    expect(harness.fits[0].fitCalls).toBe(1);
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'pty_resize')).toHaveLength(1);

    harness.controller.scheduleFit();
    harness.frames.flush(64);
    await flushPromises();
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'pty_resize')).toHaveLength(1);

    harness.fits[0].nextSize = { cols: 100, rows: 32 };
    harness.controller.scheduleFit();
    harness.frames.flush(80);
    await flushPromises();
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'pty_resize')).toHaveLength(2);
  });

  it('focuses only a selected pane controller', () => {
    let selected = 'pane-a';
    const first = createHarness('pane-a', { selected: () => selected === 'pane-a' });
    const second = createHarness('pane-b', { selected: () => selected === 'pane-b' });

    first.controller.focus();
    second.controller.focus();
    expect(first.terminals[0].focusCalls).toBe(1);
    expect(second.terminals[0].focusCalls).toBe(0);

    selected = 'pane-b';
    second.controller.focus();
    expect(second.terminals[0].focusCalls).toBe(1);
  });

  it('disposes all pane-owned work exactly once without cancelling another pane', () => {
    vi.useFakeTimers();
    const frames = frameQueue();
    const scheduler = new FrameScheduler(frames.requestFrame);
    const ptyDisposals: string[] = [];
    const ptyFactory: TerminalPanePtyFactory = (options) => {
      const client: TerminalPanePtyClient = {
        threadId: options.threadId,
        receive(input) {
          options.write(new Uint8Array(Buffer.from(input.bytesBase64, 'base64')), () => undefined);
          return true;
        },
        prepareForPtyStart: () => 1,
        restoreAfterFailedPtyStart: () => undefined,
        adoptRunningPty: async () => false,
        setVisible: async () => false,
        markPtyStarted: async () => false,
        markPtyExited: () => false,
        stopPtyDelivery: () => undefined,
        dispose: () => { ptyDisposals.push(options.threadId); },
      };
      return client;
    };
    const first = createHarness('dispose-a', {
      frames,
      scheduler,
      visibility: { ...visible, paneVisible: false },
      ptyFactory,
    });
    const second = createHarness('dispose-b', { frames, scheduler, ptyFactory });
    first.controller.receive(batch('dispose-a', 1, [1]));
    second.controller.receive(batch('dispose-b', 1, [2]));
    expect(frames.queued).toHaveLength(1);

    first.controller.dispose();
    first.controller.dispose();
    frames.flush();

    expect(first.observerDisposals.sort()).toEqual(['intersection', 'resize']);
    expect(first.terminals[0].registrationDisposals).toBe(2);
    expect(first.fits[0].disposeCalls).toBe(1);
    expect(first.webgls[0].contextLossDisposals).toBe(1);
    expect(first.webgls[0].disposeCalls).toBe(1);
    expect(first.terminals[0].disposeCalls).toBe(1);
    expect(ptyDisposals.filter((id) => id === 'dispose-a')).toHaveLength(1);
    expect(second.terminals[0].writes).toHaveLength(1);
    expect(second.controller.rendererSnapshot().state).toBe('webgl');
    vi.advanceTimersByTime(100);
    expect(first.terminals[0].writes).toHaveLength(0);
  });

  it('returns six streaming panes and every owned runtime resource to zero', async () => {
    vi.useFakeTimers();
    const frames = frameQueue();
    const scheduler = new FrameScheduler(frames.requestFrame);
    const panes = Array.from({ length: 6 }, (_, index) =>
      createHarness(`resource-pane-${index}`, {
        frames,
        scheduler,
        visibility: index < 3 ? visible : { ...visible, paneVisible: false },
      }));

    for (const [index, pane] of panes.entries()) {
      pane.controller.receive(batch(`resource-pane-${index}`, 1, [index + 1]));
    }
    frames.flush();
    panes[0].invoke.mockRejectedValueOnce(new Error('ack unavailable'));
    panes[0].terminals[0].writes[0].complete();
    await flushPromises();
    panes[0].webgls[0].loseContext();

    expect(snapshotRuntimeResources()).toEqual({
      paneControllers: 6,
      ptyClients: 6,
      terminals: 6,
      fitAddons: 6,
      webglAddons: 5,
      resizeObservers: 6,
      intersectionObservers: 6,
      timers: 4,
      frameCallbacks: 1,
    });

    for (const pane of panes) pane.controller.dispose();

    expect(snapshotRuntimeResources()).toEqual({
      paneControllers: 0,
      ptyClients: 0,
      terminals: 0,
      fitAddons: 0,
      webglAddons: 0,
      resizeObservers: 0,
      intersectionObservers: 0,
      timers: 0,
      frameCallbacks: 0,
    });
  });

  it('loads WebGL after open and falls back safely when setup fails', () => {
    const lifecycleEvents: string[] = [];
    const success = createHarness('webgl-success', { lifecycleEvents });
    expect(success.terminals[0].opened).toHaveLength(1);
    expect(success.terminals[0].options.scrollback).toBe(10_000);
    expect(success.terminals[0].loadedAddons).toEqual([success.fits[0], success.webgls[0]]);
    expect(lifecycleEvents).toEqual(['open', 'webgl']);
    expect(success.controller.rendererSnapshot().state).toBe('webgl');
    expect(success.controller.rendererSnapshot().fallbackReason).toBeNull();

    const failedAddon = new FakeWebglAddon(new Error('GPU load failed'));
    const loadFailure = createHarness('webgl-load-failure', {
      webglFactory: () => failedAddon,
    });
    expect(loadFailure.controller.rendererSnapshot()).toMatchObject({
      state: 'fallback',
      fallbackReason: 'webgl_setup_failed',
    });
    expect(failedAddon.disposeCalls).toBe(1);
    expect(loadFailure.terminals[0].loadedAddons).toEqual([loadFailure.fits[0]]);

    const unavailable = createHarness('webgl-unavailable', { webglFactory: () => null });
    expect(unavailable.controller.rendererSnapshot()).toMatchObject({
      state: 'fallback',
      fallbackReason: 'webgl_unavailable',
    });
  });

  it('recreates WebGL exactly once on a visible frame and schedules a fresh fit', () => {
    const first = new FakeWebglAddon();
    const recovered = new FakeWebglAddon();
    const factory = vi.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(recovered);
    const harness = createHarness('webgl-recovery', { webglFactory: factory });
    harness.frames.flush();
    const fitsBeforeLoss = harness.fits[0].fitCalls;

    first.loseContext();
    expect(harness.controller.rendererSnapshot()).toMatchObject({
      state: 'recovering',
      fallbackReason: null,
    });
    expect(first.contextLossDisposals).toBe(1);
    expect(first.disposeCalls).toBe(1);

    harness.frames.flush(32);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(harness.terminals[0].loadedAddons.at(-1)).toBe(recovered);
    expect(harness.controller.rendererSnapshot()).toMatchObject({
      state: 'webgl',
      fallbackReason: null,
    });
    expect(harness.frames.queued).toHaveLength(1);
    harness.frames.flush(48);
    expect(harness.fits[0].fitCalls).toBe(fitsBeforeLoss + 1);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(harness.terminals[0].disposeCalls).toBe(0);
    expect(harness.fits[0].disposeCalls).toBe(0);
  });

  it('keeps disposed state when the recovery factory disposes the pane', () => {
    const first = new FakeWebglAddon();
    const replacement = new FakeWebglAddon();
    let controller: TerminalPaneController | null = null;
    let factoryCalls = 0;
    const harness = createHarness('webgl-reentrant-dispose', {
      webglFactory: () => {
        factoryCalls += 1;
        if (factoryCalls === 1) return first;
        controller?.dispose();
        return replacement;
      },
    });
    controller = harness.controller;
    harness.frames.flush();

    first.loseContext();
    harness.frames.flush(32);

    expect(harness.controller.rendererSnapshot().state).toBe('disposed');
    expect(replacement.disposeCalls).toBe(1);
    expect(replacement.contextLossDisposals).toBe(0);
    expect(harness.terminals[0].loadedAddons).not.toContain(replacement);
    expect(harness.frames.queued).toHaveLength(0);
  });

  it.each([
    ['null recreation', () => null],
    ['factory throw', () => { throw new Error('recreate failed'); }],
    ['load throw', () => new FakeWebglAddon(new Error('load failed'))],
  ])('falls back without crashing after %s', (_label, recreate) => {
    const first = new FakeWebglAddon();
    let factoryCalls = 0;
    const reportError = vi.fn();
    const harness = createHarness(`webgl-failed-${_label}`, {
      webglFactory: () => {
        factoryCalls += 1;
        return factoryCalls === 1 ? first : recreate();
      },
      reportError,
    });
    harness.frames.flush();

    harness.fits[0].nextSize = { cols: 104, rows: 31 };
    expect(() => first.loseContext()).not.toThrow();
    expect(() => harness.frames.flush(32)).not.toThrow();
    harness.frames.flush(48);
    expect(harness.terminals[0].cols).toBe(104);

    const snapshot = harness.controller.rendererSnapshot();
    expect(snapshot.state).toBe('fallback');
    expect(snapshot.fallbackReason).toBe('webgl_recovery_failed');
    expect(snapshot.fallbackReason).toMatch(/^[a-z0-9_]{1,64}$/);
    expect(factoryCalls).toBe(2);
    expect(harness.terminals[0].disposeCalls).toBe(0);
    expect(harness.fits[0].disposeCalls).toBe(0);
  });

  it('keeps a second loss inside the recovery cooldown on fallback without retrying', () => {
    let timestamp = 1_000;
    const first = new FakeWebglAddon();
    const recovered = new FakeWebglAddon();
    const factory = vi.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(recovered);
    const harness = createHarness('webgl-cooldown', {
      webglFactory: factory,
      now: () => timestamp,
    });
    harness.frames.flush();
    first.loseContext();
    harness.frames.flush(32);

    harness.frames.flush(40);
    harness.fits[0].nextSize = { cols: 103, rows: 31 };
    timestamp += 29_999;
    recovered.loseContext();

    expect(harness.controller.rendererSnapshot()).toMatchObject({
      state: 'fallback',
      fallbackReason: 'webgl_recovery_cooldown',
    });
    expect(recovered.contextLossDisposals).toBe(1);
    expect(recovered.disposeCalls).toBe(1);
    harness.frames.flush(48);
    expect(harness.terminals[0].cols).toBe(103);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('keeps disposed state when cooldown evaluation disposes the pane', () => {
    let controller: TerminalPaneController | null = null;
    let nowCalls = 0;
    const harness = createHarness('webgl-cooldown-reentrant-dispose', {
      now: () => {
        nowCalls += 1;
        if (nowCalls === 1) return 0;
        controller?.dispose();
        return 30_000;
      },
    });
    controller = harness.controller;
    harness.frames.flush();

    harness.webgls[0].loseContext();
    harness.frames.flush(32);
    harness.frames.flush(48);
    const recovered = harness.webgls[1];

    recovered.loseContext();

    expect(harness.controller.rendererSnapshot().state).toBe('disposed');
    expect(recovered.contextLossDisposals).toBe(1);
    expect(recovered.disposeCalls).toBe(1);
    expect(harness.frames.queued).toHaveLength(0);
  });

  it('permits recovery at 30 seconds and resets cooldown on success', () => {
    let timestamp = 10;
    const addons = [new FakeWebglAddon(), new FakeWebglAddon(), new FakeWebglAddon()];
    const factory = vi.fn(() => addons.shift() ?? null);
    const harness = createHarness('webgl-cooldown-reset', {
      webglFactory: factory,
      now: () => timestamp,
    });
    harness.frames.flush();

    const initial = harness.terminals[0].loadedAddons.at(-1) as FakeWebglAddon;
    initial.loseContext();
    harness.frames.flush(32);
    const firstRecovery = harness.terminals[0].loadedAddons.at(-1) as FakeWebglAddon;

    timestamp += 30_000;
    firstRecovery.loseContext();
    expect(harness.controller.rendererSnapshot().state).toBe('recovering');
    harness.frames.flush(48);
    expect(harness.controller.rendererSnapshot().state).toBe('webgl');
    expect(factory).toHaveBeenCalledTimes(3);

    harness.frames.flush(40);
    harness.fits[0].nextSize = { cols: 103, rows: 31 };
    timestamp += 29_999;
    const secondRecovery = harness.terminals[0].loadedAddons.at(-1) as FakeWebglAddon;
    secondRecovery.loseContext();
    expect(harness.controller.rendererSnapshot()).toMatchObject({
      state: 'fallback',
      fallbackReason: 'webgl_recovery_cooldown',
    });
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('defers recovery until a hidden pane becomes visible and measurably sized', async () => {
    const first = new FakeWebglAddon();
    const recovered = new FakeWebglAddon();
    const factory = vi.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(recovered);
    const harness = createHarness('webgl-hidden-recovery', {
      visibility: { ...visible, paneVisible: false },
      webglFactory: factory,
    });

    first.loseContext();
    harness.frames.flush();
    expect(harness.controller.rendererSnapshot().state).toBe('recovering');
    expect(factory).toHaveBeenCalledTimes(1);

    harness.element.clientWidth = 0;
    await harness.controller.setVisibility(visible);
    harness.frames.flush(32);
    expect(harness.controller.rendererSnapshot().state).toBe('recovering');
    expect(factory).toHaveBeenCalledTimes(1);

    harness.element.clientWidth = 640;
    harness.controller.scheduleFit();
    harness.frames.flush(48);
    expect(harness.controller.rendererSnapshot().state).toBe('webgl');
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('isolates renderer recovery from other panes', () => {
    const first = createHarness('webgl-isolation-a');
    const second = createHarness('webgl-isolation-b');
    first.frames.flush();
    second.frames.flush();

    first.webgls[0].loseContext();
    first.frames.flush(32);

    expect(first.controller.rendererSnapshot().state).toBe('webgl');
    expect(first.webgls).toHaveLength(2);
    expect(second.controller.rendererSnapshot().state).toBe('webgl');
    expect(second.webgls).toHaveLength(1);
    expect(second.webgls[0].disposeCalls).toBe(0);
    expect(second.terminals[0].disposeCalls).toBe(0);
  });

  it('continues raw PTY delivery through renderer recovery', () => {
    const ptyDispose = vi.fn();
    const ptyStop = vi.fn();
    const ptyFactory: TerminalPanePtyFactory = (options) => {
      const client = createPtyClient(options);
      return {
        ...client,
        receive: routePtyBatch,
        stopPtyDelivery() {
          ptyStop();
          client.stopPtyDelivery();
        },
        dispose() {
          ptyDispose();
          client.dispose();
        },
      };
    };
    const harness = createHarness('webgl-raw-continuity', { ptyFactory });
    harness.frames.flush();
    harness.webgls[0].loseContext();

    expect(harness.controller.receive(batch('webgl-raw-continuity', 1, [7, 8, 9]))).toBe(true);
    harness.frames.flush(32);

    expect(harness.controller.rendererSnapshot().state).toBe('webgl');
    expect(harness.terminals[0].writes).toHaveLength(1);
    expect(Array.from(harness.terminals[0].writes[0].data as Uint8Array)).toEqual([7, 8, 9]);
    expect(harness.terminals[0].disposeCalls).toBe(0);
    expect(harness.fits[0].disposeCalls).toBe(0);
    expect(ptyStop).not.toHaveBeenCalled();
    expect(ptyDispose).not.toHaveBeenCalled();
  });
});

describe('TerminalPaneController resize resilience', () => {
  type IntersectionEntries = Array<{ isIntersecting: boolean }>;

  function createObservedHarness(paneId: string) {
    const frames = frameQueue();
    const scheduler = new FrameScheduler(frames.requestFrame);
    const element = new FakeElement();
    const timers: Array<{ id: number; callback: () => void; delay: number }> = [];
    let nextTimerId = 1;
    let notifyIntersection: (entries: IntersectionEntries) => void = () => undefined;
    const fits: FakeFitAddon[] = [];
    const controller = createTerminalPaneController({
      paneId,
      threadId: paneId,
      container: element,
      frameScheduler: scheduler,
      invoke: vi.fn(async () => undefined),
      initialVisibility: visible,
      terminalFactory: (terminalOptions) => new FakeTerminal(terminalOptions),
      fitAddonFactory: (terminal) => {
        const fit = new FakeFitAddon(terminal as unknown as FakeTerminal);
        fits.push(fit);
        return fit;
      },
      webglAddonFactory: () => null,
      createResizeObserver: () => ({ observe: () => undefined, disconnect: () => undefined }),
      createIntersectionObserver: (callback) => {
        notifyIntersection = callback;
        return { observe: () => undefined, disconnect: () => undefined };
      },
      documentTarget: null,
      setTimer: (callback, delay) => {
        const id = nextTimerId++;
        timers.push({ id, callback, delay });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        const index = timers.findIndex((entry) => entry.id === (timer as unknown as number));
        if (index !== -1) timers.splice(index, 1);
      },
    });
    controllers.push(controller);
    return {
      controller,
      element,
      fits,
      frames,
      timers,
      intersect: (isIntersecting: boolean) => notifyIntersection([{ isIntersecting }]),
    };
  }

  it('keeps the visible cadence when a layout rebuild momentarily detaches the pane', async () => {
    const harness = createObservedHarness('pane-blip');

    harness.intersect(false);
    await flushPromises();

    // Nothing is applied yet: the pane owes the debounce before it counts as hidden.
    expect(harness.controller.rendererSnapshot().effectiveVisible).toBe(true);
    expect(harness.timers.map((timer) => timer.delay)).toEqual([250]);

    harness.intersect(true);
    await flushPromises();

    expect(harness.timers).toHaveLength(0);
    expect(harness.controller.rendererSnapshot().visibility.intersecting).toBe(true);
    expect(harness.controller.rendererSnapshot().effectiveVisible).toBe(true);
  });

  it('still drops to the hidden cadence once the pane stays off screen', async () => {
    const harness = createObservedHarness('pane-offscreen');

    harness.intersect(false);
    const debounce = harness.timers.shift();
    expect(debounce?.delay).toBe(250);
    debounce?.callback();
    await flushPromises();

    expect(harness.controller.rendererSnapshot().visibility.intersecting).toBe(false);
    expect(harness.controller.rendererSnapshot().effectiveVisible).toBe(false);
  });

  it('lets an explicit visibility update outrank a pending hide debounce', async () => {
    const harness = createObservedHarness('pane-explicit');

    harness.intersect(false);
    expect(harness.timers).toHaveLength(1);

    await harness.controller.setVisibility({
      documentVisible: true,
      paneVisible: true,
      intersecting: true,
    });

    expect(harness.timers).toHaveLength(0);
    expect(harness.controller.rendererSnapshot().effectiveVisible).toBe(true);
  });

  it('applies a dequeued offscreen debounce to the latest visibility state only', async () => {
    const harness = createObservedHarness('pane-stale-hide');

    harness.intersect(false);
    const debounce = harness.timers.shift();
    expect(debounce?.delay).toBe(250);

    await harness.controller.setVisibility({
      documentVisible: false,
      paneVisible: false,
      intersecting: true,
    });
    debounce?.callback();
    await flushPromises();

    expect(harness.controller.rendererSnapshot().visibility).toEqual({
      documentVisible: false,
      paneVisible: false,
      intersecting: false,
    });
  });

  it('drops a pending hide debounce on disposal', () => {
    const harness = createObservedHarness('pane-disposed');

    harness.intersect(false);
    expect(harness.timers).toHaveLength(1);

    harness.controller.dispose();
    expect(harness.timers).toHaveLength(0);
  });

  it('retries a fit that threw instead of stranding the pane at a stale size', () => {
    const harness = createObservedHarness('pane-fit-retry');
    harness.frames.flush();
    const fit = harness.fits[0];
    fit.fitCalls = 0;

    const failure = new Error('measurement unavailable');
    let shouldThrow = true;
    const originalFit = fit.fit.bind(fit);
    fit.fit = () => {
      originalFit();
      if (shouldThrow) throw failure;
    };

    harness.controller.scheduleFit();
    harness.frames.flush();
    expect(fit.fitCalls).toBe(1);

    // The next visible frame has to retry: the failed fit never landed, so the
    // pane is still sized for whatever box it held before.
    shouldThrow = false;
    harness.controller.write('after the failure');
    harness.frames.flush();
    expect(fit.fitCalls).toBe(2);

    harness.controller.write('once fitted');
    harness.frames.flush();
    expect(fit.fitCalls).toBe(2);
  });
});

describe('Tauri terminal controller integration', () => {
  const mainSource = readFileSync(
    resolve(process.cwd(), 'native/desktop/psyche-build-tauri/web/main.js'),
    'utf8',
  );
  const runtimeEntry = readFileSync(
    resolve(process.cwd(), 'native/desktop/psyche-build-tauri/web/runtime/runtime-entry.ts'),
    'utf8',
  );
  const runtimeBundle = readFileSync(
    resolve(process.cwd(), 'native/desktop/psyche-build-tauri/web/runtime.bundle.js'),
    'utf8',
  );

  it('mounts terminals through the runtime controller and removes global fit/output ownership', () => {
    expect(runtimeEntry).toContain("export { createTerminalPaneController }");
    expect(mainSource).toContain('PsycheRuntime.createTerminalPaneController({');
    expect(mainSource).toContain('thread.terminalController = controller;');
    expect(mainSource).toContain('thread.term = controller.compatibilityTerminal();');
    expect(mainSource).not.toContain('var visiblePaneFitFrame');
    expect(mainSource).not.toContain('function fitVisiblePanes(');
    expect(mainSource).not.toContain('function scheduleVisiblePaneFit(');
    expect(mainSource).not.toContain('thread.fit');
    expect(mainSource).not.toMatch(/new window\.Terminal|new window\.FitAddon|new window\.WebglAddon/);
    expect(mainSource).not.toContain('ptyRuntime.routePtyBatch(payload)');
    expect(mainSource).toContain('thread.terminalController.receive(payload)');
    expect(mainSource).toContain('thread.terminalController.setTheme(terminalTheme(thread.host));');
  });

  it('ships the WebGL recovery and cooldown state machine in the runtime bundle', () => {
    expect(runtimeBundle).toContain('webgl_recovery_failed');
    expect(runtimeBundle).toContain('webgl_recovery_cooldown');
  });

});

describe('measured terminal columns', () => {
  it('uses fractional parent widths and only the measured scrollbar reservation', async () => {
    const { measuredColumns } = await import('../native/desktop/psyche-build-tauri/web/runtime/terminal-pane-controller');
    expect(measuredColumns(201.5, 7.5, 14)).toBe(25);
    expect(measuredColumns(201.25, 7.5, 14)).toBe(24);
    expect(measuredColumns(201.5, 7.5, 0)).toBe(26);
    expect(measuredColumns(201.5, 0, 14)).toBeNull();
    for (const cell of [7.25, 7.5, 7.75, 8, 8.4]) {
      for (let step = 800; step < 5600; step++) {
        const width = step / 4 - 12;
        const cols = measuredColumns(width, cell, 14)!;
        const slack = width - 14 - cols * cell;
        if (slack < -1e-8 || slack >= cell + 1e-8) throw Error('unexpected slack ' + slack);
      }
    }
  });
});

describe('whole CSS pixel xterm canvas', () => {
  it('fits the largest rounded canvas even when the previous grid rounded its cell up', async () => {
    const { canvasColumns } = await import('../native/desktop/psyche-build-tauri/web/runtime/terminal-pane-controller');
    expect(canvasColumns(288, 7.827, 14)).toBe(35);
    expect(canvasColumns(1399.5, 7.827, 14)).toBe(177);
    expect(canvasColumns(201.5, 7.5, 14)).toBe(24);
    for (const cell of [7.25, 7.5, 7.827, 8.05, 8.4]) {
      for (let q = 750; q <= 6000; q++) {
        const available = q / 4 - 14;
        const cols = canvasColumns(q / 4, cell, 14)!;
        if (Math.round(cols * cell) > available || Math.round((cols + 1) * cell) <= available) {
          throw new Error('non-maximal canvas at ' + available);
        }
      }
    }
  });
});

describe('vendored xterm alternate screen resize', () => {
  it.each([44, 146])('preserves a full alternate grid through grow/shrink/grow at %i columns', async cols => {
    const { createRequire } = await import('node:module');
    const { fitTerminal } = await import('../native/desktop/psyche-build-tauri/web/runtime/terminal-pane-controller');
    const { Terminal } = createRequire(import.meta.url)(resolve('native/desktop/psyche-build-tauri/web/xterm.js'));
    const term = new Terminal({ allowProposedApi: true, cols: 80, rows: 24 });
    const write = (text: string) => new Promise<void>(resolve => term.write(text, resolve));
    const fit = (width: number, height: number) => fitTerminal(term, {
      proposeDimensions: () => ({ cols: width, rows: height }),
      fit: () => term.resize(width, height), dispose() {},
    });
    try {
      fit(57, 30);
      fit(44, 22);
      await write('normal history\r\n'.repeat(50));
      await write('\x1b[?1049h' + '\r\n'.repeat(32) + '\x1b[21;1Hvisible');
      fit(cols, 34);
      expect(term.buffer.active.type).toBe('alternate');
      expect(term.buffer.active.getLine(20).translateToString(true)).toBe('visible');
      await write('\x1b[34;1H');
      fit(122, 29);
      fit(157, 37);
      // Check before writing. A missing line stops xterm's parser and the
      // callback that authorizes the next PTY acknowledgement never runs.
      expect(term.buffer.active.length).toBe(term.rows);
      await write('\x1b[H' + '\n'.repeat(36) + 'last');
      expect(term.buffer.active.getLine(36).translateToString(true)).toBe('last');
      await write('\x1b[?1049l');
      expect(term.buffer.normal.getLine(0).translateToString(true)).toContain('normal history');
    } finally {
      term.dispose();
    }
  });
});

it('keeps alternate scrolling margins and offset intact on a no-op fit', async () => {
  const { createRequire } = await import('node:module');
  const { fitTerminal } = await import('../native/desktop/psyche-build-tauri/web/runtime/terminal-pane-controller');
  const { Terminal } = createRequire(import.meta.url)(resolve('native/desktop/psyche-build-tauri/web/xterm.js'));
  const term = new Terminal({ allowProposedApi: true, cols: 57, rows: 30 });
  try {
    term.resize(44, 22);
    await new Promise<void>(resolve => term.write('\x1b[?1049h' + '\r\n'.repeat(32) + '\x1b[4;15r', resolve));
    const alt = term._core._bufferService.buffers.alt;
    const before = [alt.scrollTop, alt.scrollBottom, alt.ybase];
    expect(before).toEqual([3, 14, 8]);
    fitTerminal(term, {
      proposeDimensions: () => ({ cols: 44, rows: 22 }),
      fit: () => term.resize(44, 22), dispose() {},
    });
    expect([alt.scrollTop, alt.scrollBottom, alt.ybase]).toEqual(before);
  } finally {
    term.dispose();
  }
});

it('keeps the last row at a rounded canvas boundary across repeated fits', async () => {
  const { fitTerminal } = await import('../native/desktop/psyche-build-tauri/web/runtime/terminal-pane-controller');
  const rect = (width: number, height: number) => ({ getBoundingClientRect: () => ({width, height}) });
  const terminal = {
    cols: 100, rows: 45,
    _core: { _renderService: { dimensions: { device: { cell: { width: 16, height: 37 } } } } },
    element: {
      ...rect(814, 444), parentElement: rect(814, 833),
      querySelector: (selector: string) => selector === '.xterm-screen' ? rect(800, Math.round(terminal.rows * 18.5))
        : selector === '.scrollbar.vertical' ? rect(14, 833) : null,
      ownerDocument: { defaultView: { devicePixelRatio: 2, getComputedStyle: () => ({
        paddingLeft: '0', paddingRight: '0', paddingTop: '0', paddingBottom: '0',
      }) } },
    },
    resize(_cols: number, rows: number) { this.rows = rows; },
  };
  for (let i = 0; i < 4; i++) {
    fitTerminal(terminal as unknown as Parameters<typeof fitTerminal>[0], {
      proposeDimensions: () => ({ cols: 100, rows: 44 }), fit() {}, dispose() {},
    });
    expect(terminal.rows).toBe(45);
  }
});

describe('tmux attach probes with the vendored xterm parser', () => {
  const theme = '\x1b[?2031h\x1b[?996n';
  const attributes = '\x1b[c\x1b[>c\x1b[>q';
  const sync = '\x1b[?2026$p';
  const replies = ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[?2026;2$y'];

  const colours = '\x1b]10;?\x1b\\\x1b]11;?\x1b\\';

  async function pane(withWindowReports = false) {
    const { createRequire } = await import('node:module');
    const { Terminal } = createRequire(import.meta.url)(resolve('native/desktop/psyche-build-tauri/web/xterm.js'));
    const term = new Terminal({
      allowProposedApi: true,
      windowOptions: withWindowReports ? {
        getWinSizeChars: true, getWinSizePixels: true, getCellSizePixels: true,
      } : {},
    });
    // No DOM or operating system clipboard. Exercise actual parser, input and paste paths.
    term.open = () => {
      term._core._themeService = {
        colors: { foreground: { rgba: 0xffffffff }, background: { rgba: 255 }, ansi: [{ rgba: 255 }] },
      };
      if (withWindowReports) {
        term._core._renderService = {
          refreshRows() {},
          dimensions: { css: { canvas: { height: 400, width: 600 }, cell: { height: 10, width: 5 } } },
        };
      }
    };
    term._core.textarea = { value: '' };
    const data: string[] = [];
    const frames = frameQueue();
    const id = 'startup-probes';
    const invoke = vi.fn(async (_command: string) => undefined);
    const controller = createTerminalPaneController({
      paneId: id, threadId: id, container: new FakeElement(),
      frameScheduler: new FrameScheduler(frames.requestFrame),
      terminalFactory: () => term, fitAddonFactory: () => null, webglAddonFactory: () => null,
      initialVisibility: visible, ...unavailableObserverFactories,
      invoke, onData: value => data.push(value),
    });
    controllers.push(controller);
    let generation = 0;
    let sequence = 0;
    async function start(transport?: 'tmux') {
      sequence = 0;
      await controller.markPtyStarted(controller.prepareForPtyStart(), ++generation, transport);
    }
    async function output(text: string | Uint8Array, deferFrame = false) {
      const parsed = new Promise<void>(resolve => {
        const sub = term.onWriteParsed(() => {
          if (controller.rendererSnapshot().writeInProgress) return;
          sub.dispose();
          resolve();
        });
      });
      expect(controller.receive({ ...batch(id, ++sequence, [...Buffer.from(text)]), generation })).toBe(true);
      if (deferFrame) await Promise.resolve();
      frames.flush();
      await parsed;
      await flushPromises();
    }
    return { controller, data, term, start, output, invoke };
  }

  it('avoids unsolicited Bash input from the split tmux 3.8 startup exchange on attach and reattach', async () => {
    const { controller, data, term, start, output } = await pane();
    for (const generation of [1, 2]) {
      await start('tmux');
      await output(theme + '\x1b[m\x1b[?25h\x1b[');
      await output('c\x1b[>c\x1b[>q\x1b[?20');
      await output('26$p');
      expect(data.splice(0)).toEqual([]);
      // Later application queries and synchronized output controls still work.
      await output(attributes + sync + '\x1b[?2026h' + sync + '\x1b[?2026l');
      expect(data.splice(0)).toEqual([...replies, '\x1b[?2026;1$y']);
      term.input('codex');
      expect(data.splice(0)).toEqual(['codex']);
      expect(controller.markPtyExited(generation)).toBe(true);
    }
  });

  it('preserves identical keyboard bytes and bracketed paste even while an attach is negotiating', async () => {
    const { data, term, start, output } = await pane();
    await start('tmux');
    await output('\x1b[?2004h' + theme);
    for (const value of replies) term.input(value);
    term.paste(replies.join(''));
    await output(attributes + sync + '\x1b[5n');
    expect(data).toEqual([...replies, '\x1b[200~' + replies.join('') + '\x1b[201~', '\x1b[0n']);
  });

  it('leaves direct sessions and unrelated or reordered queries alone', async () => {
    const { data, start, output } = await pane();
    await start();
    await output(theme + attributes + sync);
    expect(data.splice(0)).toEqual(replies);
    await start('tmux');
    await output(theme + sync + attributes);
    expect(data).toEqual([replies[2], replies[0], replies[1]]);
  });

  it('does not carry a partial exchange into another generation or late ordinary output', async () => {
    const { data, start, output } = await pane();
    await start('tmux');
    await output(theme);
    await start('tmux');
    await output(attributes + sync);
    expect(data.splice(0)).toEqual(replies);
    await start('tmux');
    await output(theme + 'x'.repeat(4096));
    await output(attributes + sync);
    expect(data).toEqual(replies);
  });

  it.each([4096, 4096 - theme.length - 2])(
    'ends the probe window inside a single PTY batch after %i filler bytes with one acknowledgement',
    async count => {
      const { data, start, output, invoke, controller } = await pane();
      await start('tmux');
      await output(theme + 'x'.repeat(count) + attributes + sync + 'tail');
      expect(data).toEqual(replies);
      expect(controller.tail(2).replace('\n', '')).toContain('tail');
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_ack')).toHaveLength(1);
    },
  );

  it('handles a valid handshake before the boundary and renders a split UTF-8 character once', async () => {
    const { data, start, output, invoke, controller } = await pane();
    await start('tmux');
    await output(theme);
    const padding = ' '.repeat(4095 - theme.length - attributes.length - sync.length);
    await output(attributes + sync + padding + '雪' + attributes + sync);
    expect(data).toEqual(replies);
    expect(controller.tail(1).trim()).toBe('雪');
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_ack')).toHaveLength(2);
  });

  it.each([false, true])(
    'keeps the old tmux probes isolated during replacement (frame pending: %s)',
    async deferFrame => {
      const { data, start, output, invoke, controller, term } = await pane();
      await start('tmux');
      const pending = output(theme + attributes + sync + colours + 'x'.repeat(4100), deferFrame);
      expect(controller.markPtyExited(1)).toBe(true);
      await start('tmux');
      term.input('codex');
      await pending;
      expect(data.splice(0)).toEqual(['codex']);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_ack')).toHaveLength(0);
      await output(theme + attributes + sync);
      expect(data).toEqual([]);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_ack')).toHaveLength(1);
    },
  );

  it('keeps later stale queries out of the new client and preserves its own colours and input', async () => {
    const { data, start, output, controller, term } = await pane();
    await start('tmux');
    await output(theme + attributes + sync + 'x'.repeat(4100));
    const pending = output(colours + '\x1b]10;?;?\x07' + attributes + sync + '\x1b[5n');
    expect(controller.markPtyExited(1)).toBe(true);
    await start();
    term.input(colours);
    await pending;
    expect(data.splice(0)).toEqual([colours]);
    await output(colours + attributes + sync + '\x1b[5n');
    expect(data).toEqual([
      expect.stringContaining(']10;rgb:'), expect.stringContaining(']11;rgb:'), ...replies, '\x1b[0n',
    ]);
  });

  it('isolates late palette, status string, focus and window responses from a replacement PTY', async () => {
    const { data, start, output, controller, term } = await pane(true);
    const queries = '\x1b]4;0;?\x07\x1bP$qm\x1b\\\x1b[?1004h\x1b[14t\x1b[16t\x1b[18t';
    await start();
    const pending = output(queries);
    expect(controller.markPtyExited(1)).toBe(true);
    await start('tmux');
    term.input(queries);
    await pending;
    expect(data.splice(0)).toEqual([queries]);
    expect(term.modes.sendFocusMode).toBe(false);
    await output(queries);
    expect(data).toEqual([
      '\x1b]4;0;rgb:0000/0000/0000\x1b\\', '\x1bP1$r0m\x1b\\', '\x1b[O',
      '\x1b[4;400;600t', '\x1b[6;10;5t', '\x1b[8;24;80t',
    ]);
    expect(term.modes.sendFocusMode).toBe(true);
  });

  it.each(['\x1b[5', '\x1b]10;?', '\x1bP$qm'])(
    'cancels incomplete control %j before the next generation without a PTY reply',
    async prefix => {
      const { data, start, output, controller, invoke } = await pane();
      await start();
      await output(prefix);
      expect(controller.markPtyExited(1)).toBe(true);
      await start();
      await output('new shell');
      expect(data).toEqual([]);
      expect(controller.tail(1)).toBe('new shell');
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_ack')).toHaveLength(2);
    },
  );

  it('orders cancellation after queued old output and before the next tmux startup', async () => {
    const { data, start, output, controller, invoke } = await pane();
    await start();
    const pending = output('old\r\n\x1b]10;?', true);
    expect(controller.markPtyExited(1)).toBe(true);
    await start('tmux');
    await pending;
    await output(theme + attributes + sync + 'new');
    expect(controller.tail(2)).toBe('old\nnew');
    expect(data).toEqual([]);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'pty_ack')).toHaveLength(1);
  });

  it('never completes an old UTF-8 character with the replacement’s bytes', async () => {
    const { data, start, output, controller } = await pane();
    await start('tmux');
    await output('history ');
    await output(Uint8Array.of(0xe9, 0x9b));
    expect(controller.markPtyExited(1)).toBe(true);
    await start('tmux');
    await output(Uint8Array.of(0xaa, 110, 101, 119));
    expect(controller.tail(1)).toBe('history new');
    expect(data).toEqual([]);
  });

  it('allows live CSI, OSC, DCS and UTF-8 sequences to span batches', async () => {
    const { data, start, output, controller } = await pane();
    await start();
    await output('\x1b[5');
    await output('n\x1b]10;?');
    await output('\x07\x1bP$qm');
    await output('\x1b\\');
    await output(Uint8Array.of(0xe9, 0x9b));
    await output(Uint8Array.of(0xaa));
    expect(controller.tail(1)).toBe('雪');
    expect(data).toEqual(['\x1b[0n', expect.stringContaining(']10;rgb:'), '\x1bP1$r0m\x1b\\']);
  });

  it('ends negotiation at the colour requests when tmux 3.6/3.7 omits the sync probe', async () => {
    const { data, start, output } = await pane();
    await start('tmux');
    await output(theme + attributes + '\x1b]10;?\x07\x1b]11;?\x07' + sync);
    expect(data).toEqual([expect.stringContaining(']10;rgb:'), expect.stringContaining(']11;rgb:'), replies[2]]);
  });
});
