import { describe, expect, it, vi } from 'vitest';
import { FrameScheduler } from '../../native/desktop/psyche-build-tauri/web/runtime/frame-scheduler';
import { createDeferred as deferred } from '../utils/deferred.js';
import {
  mainJs,
  PsychePanes,
  functionSource,
  compileFunction,
  FakeEventTarget,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('keeps one canonical terminal controller reference per pane', () => {
    expect(mainJs).not.toContain('ptyClient');
  });

  it('bounds and serializes PTY input while delegating resize ownership', () => {
    const send = functionSource('sendToThread');
    const mount = functionSource('mountTerminal');

    expect(mainJs).toContain('var MAX_PENDING_PTY_INPUT_BYTES = 1024 * 1024;');
    expect(mainJs).toContain('var MAX_PENDING_PTY_INPUT_WRITES = 256;');
    expect(send).toContain('pendingBytes + encoded.length > MAX_PENDING_PTY_INPUT_BYTES');
    expect(send).toContain('pendingWrites >= MAX_PENDING_PTY_INPUT_WRITES');
    expect(send).toContain('var previous = queue.inputTail;');
    expect(send).toContain('queue.inputTail = result.then');
    expect(mainJs).not.toContain('function scheduleThreadPtyResize(');
    expect(mount).toContain('PsycheRuntime.createTerminalPaneController({');
    expect(mount).not.toContain('invoke("pty_resize"');
  });

  it('quarantines queued input across PTY exit and restart', async () => {
    const handleExit = functionSource('handlePtyExit');
    expect(handleExit).toContain('thread.ptyIoQueue.closed = true;');
    expect(handleExit).toContain('thread.ptyIoQueue = {');
    const firstWrite = deferred<void>();
    const calls: number[][] = [];
    const createThreadPtyIoQueue = compileFunction<() => Record<string, unknown>>(
      functionSource('createThreadPtyIoQueue'),
      {},
    );
    const resetThreadPtyIoQueue = (thread: Record<string, unknown>) => {
      (thread.ptyIoQueue as { closed: boolean }).closed = true;
      thread.ptyIoQueue = createThreadPtyIoQueue();
    };
    const sendToThread = compileFunction<(
      thread: Record<string, unknown>, text: string,
    ) => Promise<boolean>>(functionSource('sendToThread'), {
      createThreadPtyIoQueue,
      MAX_PENDING_PTY_INPUT_BYTES: 1024 * 1024,
      MAX_PENDING_PTY_INPUT_WRITES: 256,
      noteThreadInput: () => undefined,
      invoke: (_command: string, args: { bytes: number[] }) => {
        calls.push(args.bytes);
        return calls.length === 1 ? firstWrite.promise : Promise.resolve();
      },
    });
    const thread = {
      id: 'thread-a', kind: 'shell', term: null,
      ptyIoQueue: createThreadPtyIoQueue(),
    };

    const oldFirst = sendToThread(thread, 'a');
    const oldQueued = sendToThread(thread, 'b');
    await Promise.resolve();
    expect(calls).toEqual([[97]]);

    resetThreadPtyIoQueue(thread);
    await expect(sendToThread(thread, 'c')).resolves.toBe(true);
    expect(calls).toEqual([[97], [99]]);

    firstWrite.resolve();
    await expect(oldFirst).resolves.toBe(true);
    await expect(oldQueued).resolves.toBe(false);
    expect(calls).toEqual([[97], [99]]);
  });

  it('makes pane dividers accessible and resizable by pointer and keyboard', () => {
    const windowTarget = new FakeEventTarget();
    const divider = new FakeEventTarget();
    const layout = { root: {} };
    const updates: Array<[string, number]> = [];
    const createPaneDivider = compileFunction<(
      node: { id: string }, ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => divider },
      window: windowTarget,
      activePaneLayout: () => layout,
      updateActiveSplit: (splitId: string, ratio: number) => updates.push([splitId, ratio]),
    });

    createPaneDivider({ id: 'split-a' }, 0.42);
    expect(divider.className).toBe('terminal-pane-divider');
    expect(divider.dataset.splitId).toBe('split-a');
    expect(divider.tabIndex).toBe(0);
    expect(Object.fromEntries(divider.attributes)).toMatchObject({
      role: 'separator',
      'aria-orientation': 'horizontal',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '42',
    });

    divider.parentElement = {
      getBoundingClientRect: () => ({ top: 100, height: 200 }),
    };
    let prevented = 0;
    divider.dispatch('pointerdown', {
      pointerId: 7, preventDefault: () => { prevented += 1; },
    });
    divider.parentElement = null;
    windowTarget.dispatch('pointermove', { pointerId: 7, clientY: 250 });
    expect(prevented).toBe(1);
    expect(updates).toEqual([['split-a', 0.75]]);
    windowTarget.dispatch('pointercancel', { pointerId: 7 });
    expect(windowTarget.listeners.get('pointermove')?.size).toBe(0);
    expect(windowTarget.listeners.get('pointerup')?.size).toBe(0);
    expect(windowTarget.listeners.get('pointercancel')?.size).toBe(0);

    divider.dispatch('keydown', {
      key: 'ArrowUp', shiftKey: false, preventDefault: () => { prevented += 1; },
    });
    const replacement = new FakeEventTarget();
    const createReplacementDivider = compileFunction<(
      node: { id: string }, ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => replacement },
      window: windowTarget,
      activePaneLayout: () => layout,
      updateActiveSplit: (splitId: string, nextRatio: number) => updates.push([splitId, nextRatio]),
    });
    createReplacementDivider({ id: 'split-a' }, 0.38);
    replacement.dispatch('keydown', {
      key: 'ArrowDown', shiftKey: true, preventDefault: () => { prevented += 1; },
    });
    replacement.dispatch('keydown', {
      key: 'Home', shiftKey: false, preventDefault: () => { prevented += 1; },
    });
    expect(updates.slice(1)).toEqual([
      ['split-a', 0.38],
      ['split-a', 0.39],
    ]);
    expect(prevented).toBe(3);
  });

  it('accumulates repeated divider keys before one coalesced pane-tree frame', () => {
    const leafA = PsychePanes.createLeaf('leaf-a', 'thread-a');
    const leafB = PsychePanes.createLeaf('leaf-b', 'thread-b');
    const layout = {
      root: PsychePanes.insertBelow(leafA, 'leaf-a', leafB, 'split-a'),
      focusedLeafId: 'leaf-a',
    };
    const frames: Array<(timestamp: number) => void> = [];
    const scheduler = new FrameScheduler((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const renderPaneWorkspace = vi.fn();
    const focusPaneDivider = vi.fn(() => true);
    const saveWorkspaceSoon = vi.fn();
    const schedulePaneTreeLayout = compileFunction<(
      focusSplitId?: string | null,
    ) => void>(functionSource('schedulePaneTreeLayout'), {
      pendingPaneDividerFocusId: null,
      terminalFrameScheduler: scheduler,
      renderPaneWorkspace,
      focusPaneDivider,
      saveWorkspaceSoon,
    });
    const updateActiveSplit = compileFunction<(
      splitId: string,
      ratio: number,
      expectedLayout?: typeof layout,
      restoreFocus?: boolean,
    ) => boolean>(functionSource('updateActiveSplit'), {
      activePaneLayout: () => layout,
      PsychePanes,
      schedulePaneTreeLayout,
    });
    const divider = new FakeEventTarget();
    const createPaneDivider = compileFunction<(
      node: typeof layout.root,
      ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => divider },
      window: new FakeEventTarget(),
      activePaneLayout: () => layout,
      updateActiveSplit,
    });
    createPaneDivider(layout.root, layout.root.ratio);

    divider.dispatch('keydown', {
      key: 'ArrowDown', shiftKey: false, preventDefault: () => undefined,
    });
    divider.dispatch('keydown', {
      key: 'ArrowDown', shiftKey: false, preventDefault: () => undefined,
    });

    expect(layout.root.ratio).toBeCloseTo(0.58);
    expect(frames).toHaveLength(1);
    expect(renderPaneWorkspace).not.toHaveBeenCalled();

    frames.shift()!(16);
    expect(renderPaneWorkspace).toHaveBeenCalledTimes(1);
    expect(focusPaneDivider).toHaveBeenCalledOnce();
    expect(focusPaneDivider).toHaveBeenCalledWith('split-a');
    expect(saveWorkspaceSoon).toHaveBeenCalledTimes(1);
  });

  type PaneLayout = { root: any; focusedLeafId: string };

  function splitBranchHarness(hostWidth: number, hostHeight: number) {
    const leafA = PsychePanes.createLeaf('leaf-a', 'thread-a');
    const leafB = PsychePanes.createLeaf('leaf-b', 'thread-b');
    const layout: PaneLayout = {
      root: PsychePanes.insertRelative(leafA, 'leaf-a', leafB, 'split-a', 'right'),
      focusedLeafId: 'leaf-a',
    };
    const branches = {
      first: { style: { flexGrow: '0.5' } },
      second: { style: { flexGrow: '0.5' } },
      divider: new FakeEventTarget(),
    };
    const scheduleTerminalPaneFits = vi.fn();
    const scheduleBrowserBounds = vi.fn();
    const applyProjectedSplitRatios = compileFunction<(
      layout: PaneLayout,
    ) => boolean>(functionSource('applyProjectedSplitRatios'), {
      terminalHost: {},
      mountedSplitBranches: new Map([['split-a', branches]]),
      effectivePaneRoot: (candidate: PaneLayout) => candidate.root,
      measuredTerminalHost: () => ({ x: 0, y: 0, width: hostWidth, height: hostHeight }),
      PANE_MINIMUMS: { width: 200, height: 137, separator: 6 },
      PsychePanes,
      scheduleTerminalPaneFits,
      scheduleBrowserBounds,
    });
    return {
      layout,
      branches,
      applyProjectedSplitRatios,
      scheduleTerminalPaneFits,
      scheduleBrowserBounds,
    };
  }

  it('restyles the mounted branches with the same ratios a full render would project', () => {
    const harness = splitBranchHarness(1000, 600);
    harness.layout.root = PsychePanes.resizeSplit(harness.layout.root, 'split-a', 0.7);
    const expected = PsychePanes.layoutRects(
      harness.layout.root,
      { x: 0, y: 0, width: 1000, height: 600 },
      { width: 200, height: 137, separator: 6 },
    ).splits[0].ratio;

    expect(harness.applyProjectedSplitRatios(harness.layout)).toBe(true);
    expect(harness.branches.first.style.flexGrow).toBe(String(expected));
    expect(harness.branches.second.style.flexGrow).toBe(String(1 - expected));
    expect(harness.branches.divider.attributes.get('aria-valuenow'))
      .toBe(String(Math.round(expected * 100)));
    expect(harness.scheduleTerminalPaneFits).toHaveBeenCalledOnce();
    expect(harness.scheduleBrowserBounds).toHaveBeenCalledOnce();
  });

  it('clamps a live divider drag to the pane minimums instead of collapsing a branch', () => {
    const harness = splitBranchHarness(1000, 600);
    harness.layout.root = PsychePanes.resizeSplit(harness.layout.root, 'split-a', 0.01);

    expect(harness.applyProjectedSplitRatios(harness.layout)).toBe(true);
    // 200px minimum over the 994px the separator leaves behind.
    expect(Number(harness.branches.first.style.flexGrow)).toBeCloseTo(200 / 994, 6);
  });

  it('defers to a full render when the mounted tree no longer matches the model', () => {
    const harness = splitBranchHarness(1000, 600);
    const nested = PsychePanes.insertRelative(
      harness.layout.root, 'leaf-b', PsychePanes.createLeaf('leaf-c', 'thread-c'), 'split-b', 'right',
    );
    harness.layout.root = nested;

    // The registry still only knows split-a, so the restyle cannot be complete.
    expect(harness.applyProjectedSplitRatios(harness.layout)).toBe(false);
    expect(harness.scheduleTerminalPaneFits).not.toHaveBeenCalled();
    expect(harness.scheduleBrowserBounds).not.toHaveBeenCalled();
  });

  it('resizes a divider drag in place and commits exactly one render when it ends', () => {
    const leafA = PsychePanes.createLeaf('leaf-a', 'thread-a');
    const leafB = PsychePanes.createLeaf('leaf-b', 'thread-b');
    const layout: PaneLayout = {
      root: PsychePanes.insertRelative(leafA, 'leaf-a', leafB, 'split-a', 'right'),
      focusedLeafId: 'leaf-a',
    };
    const applyProjectedSplitRatios = vi.fn(() => true);
    const schedulePaneTreeLayout = vi.fn();
    const updateActiveSplit = compileFunction<(
      splitId: string,
      ratio: number,
      expectedLayout?: PaneLayout,
      restoreFocus?: boolean,
      live?: boolean,
    ) => boolean>(functionSource('updateActiveSplit'), {
      activePaneLayout: () => layout,
      PsychePanes,
      schedulePaneTreeLayout,
      applyProjectedSplitRatios,
    });
    const windowTarget = new FakeEventTarget();
    const divider = new FakeEventTarget();
    const captures: number[] = [];
    const releases: number[] = [];
    (divider as unknown as Record<string, unknown>).setPointerCapture =
      (pointerId: number) => { captures.push(pointerId); };
    (divider as unknown as Record<string, unknown>).releasePointerCapture =
      (pointerId: number) => { releases.push(pointerId); };
    divider.parentElement = {
      getBoundingClientRect: () => ({ left: 0, width: 1000 }),
    };
    const createPaneDivider = compileFunction<(
      node: PaneLayout['root'], ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => divider },
      window: windowTarget,
      activePaneLayout: () => layout,
      updateActiveSplit,
      schedulePaneTreeLayout,
    });
    createPaneDivider(layout.root, 0.5);

    divider.dispatch('pointerdown', { pointerId: 4, preventDefault: () => undefined });
    expect(captures).toEqual([4]);

    windowTarget.dispatch('pointermove', { pointerId: 4, clientX: 600 });
    windowTarget.dispatch('pointermove', { pointerId: 4, clientX: 640 });
    windowTarget.dispatch('pointermove', { pointerId: 4, clientX: 700 });

    expect(layout.root.ratio).toBeCloseTo(0.7);
    expect(applyProjectedSplitRatios).toHaveBeenCalledTimes(3);
    // The point of the whole change: no pane-tree rebuild while the pointer moves.
    expect(schedulePaneTreeLayout).not.toHaveBeenCalled();

    windowTarget.dispatch('pointerup', { pointerId: 4 });
    expect(releases).toEqual([4]);
    expect(schedulePaneTreeLayout).toHaveBeenCalledTimes(1);
    expect(schedulePaneTreeLayout).toHaveBeenCalledWith(null);
  });

  it('does not commit a render when a divider is pressed without moving', () => {
    const layout = { root: { type: 'split', id: 'split-a', orientation: 'row', ratio: 0.5 } };
    const windowTarget = new FakeEventTarget();
    const divider = new FakeEventTarget();
    const schedulePaneTreeLayout = vi.fn();
    divider.parentElement = {
      getBoundingClientRect: () => ({ left: 0, width: 1000 }),
    };
    const createPaneDivider = compileFunction<(
      node: { id: string }, ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => divider },
      window: windowTarget,
      activePaneLayout: () => layout,
      updateActiveSplit: () => false,
      schedulePaneTreeLayout,
    });
    createPaneDivider({ id: 'split-a' }, 0.5);

    divider.dispatch('pointerdown', { pointerId: 9, preventDefault: () => undefined });
    windowTarget.dispatch('pointerup', { pointerId: 9 });

    expect(schedulePaneTreeLayout).not.toHaveBeenCalled();
  });

  it('ignores pointer resizing when the split has no measurable height', () => {
    const windowTarget = new FakeEventTarget();
    const divider = new FakeEventTarget();
    const layout = { root: {} };
    const updates: number[] = [];
    divider.parentElement = {
      getBoundingClientRect: () => ({ top: 20, height: 0 }),
    };
    const createPaneDivider = compileFunction<(
      node: { id: string }, ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => divider },
      window: windowTarget,
      activePaneLayout: () => layout,
      updateActiveSplit: (_splitId: string, ratio: number) => updates.push(ratio),
    });
    createPaneDivider({ id: 'split-zero' }, 0.5);
    divider.dispatch('pointerdown', { pointerId: 3, preventDefault: () => undefined });
    windowTarget.dispatch('pointermove', { pointerId: 3, clientY: 40 });
    windowTarget.dispatch('pointerup', { pointerId: 3 });
    expect(updates).toEqual([]);
    expect(windowTarget.listeners.get('pointermove')?.size || 0).toBe(0);
  });

  it('ignores stale layouts and unrelated pointers during divider drags', () => {
    const windowTarget = new FakeEventTarget();
    const divider = new FakeEventTarget();
    const originalLayout = { root: {} };
    let currentLayout = originalLayout;
    const updates: number[] = [];
    divider.parentElement = {
      getBoundingClientRect: () => ({ top: 20, height: 100 }),
    };
    const createPaneDivider = compileFunction<(
      node: { id: string }, ratio: number,
    ) => FakeEventTarget>(functionSource('createPaneDivider'), {
      document: { createElement: () => divider },
      window: windowTarget,
      activePaneLayout: () => currentLayout,
      updateActiveSplit: (_splitId: string, ratio: number) => updates.push(ratio),
    });
    createPaneDivider({ id: 'split-stale' }, 0.5);
    divider.dispatch('pointerdown', { pointerId: 11, preventDefault: () => undefined });
    windowTarget.dispatch('pointermove', { pointerId: 12, clientY: 70 });
    expect(updates).toEqual([]);
    expect(windowTarget.listeners.get('pointermove')?.size).toBe(1);

    currentLayout = { root: {} };
    windowTarget.dispatch('pointermove', { pointerId: 11, clientY: 70 });
    expect(updates).toEqual([]);
    expect(windowTarget.listeners.get('pointermove')?.size).toBe(0);
    expect(windowTarget.listeners.get('blur')?.size || 0).toBe(0);

    currentLayout = originalLayout;
    divider.parentElement = {
      getBoundingClientRect: () => ({ top: 20, height: 100 }),
    };
    divider.dispatch('pointerdown', { pointerId: 13, preventDefault: () => undefined });
    windowTarget.dispatch('blur', {});
    expect(windowTarget.listeners.get('pointermove')?.size).toBe(0);

    divider.dispatch('pointerdown', { pointerId: 14, preventDefault: () => undefined });
    windowTarget.dispatch('pointermove', { pointerId: 14, clientY: Number.NaN });
    windowTarget.dispatch('pointermove', { pointerId: 14, clientY: Number.POSITIVE_INFINITY });
    windowTarget.dispatch('pointerup', { pointerId: 14 });
    expect(updates).toEqual([]);
  });

  it('resizes only the active layout without changing its focused leaf', () => {
    const leafA = PsychePanes.createLeaf('leaf-a', 'thread-a');
    const leafB = PsychePanes.createLeaf('leaf-b', 'thread-b');
    const layout = {
      root: PsychePanes.insertBelow(leafA, 'leaf-a', leafB, 'split-a'),
      focusedLeafId: 'leaf-b',
    };
    let renders = 0;
    const otherDivider = new FakeEventTarget();
    otherDivider.dataset.splitId = 'split-other';
    const replacementDivider = new FakeEventTarget();
    replacementDivider.dataset.splitId = 'split-a';
    const focusPaneDivider = compileFunction<(splitId: string) => boolean>(
      functionSource('focusPaneDivider'),
      {
        terminalHost: { querySelectorAll: () => [otherDivider, replacementDivider] },
      },
    );
    const updateActiveSplit = compileFunction<(
      splitId: string, ratio: number, expectedLayout?: typeof layout, restoreFocus?: boolean,
    ) => boolean>(
      functionSource('updateActiveSplit'),
      {
        activePaneLayout: () => layout,
        PsychePanes,
        schedulePaneTreeLayout: (splitId: string | null) => {
          renders += 1;
          if (splitId) focusPaneDivider(splitId);
        },
      },
    );
    expect(updateActiveSplit('split-a', Number.NaN)).toBe(false);
    expect(updateActiveSplit('split-a', Number.POSITIVE_INFINITY)).toBe(false);
    expect(updateActiveSplit('split-a', 0.8, { ...layout })).toBe(false);
    expect(updateActiveSplit('split-a', 0.7, layout, true)).toBe(true);
    expect(layout.root).toMatchObject({ id: 'split-a', ratio: 0.7 });
    expect(layout.focusedLeafId).toBe('leaf-b');
    expect(renders).toBe(1);
    expect(otherDivider.focusCalls).toBe(0);
    expect(replacementDivider.focusCalls).toBe(1);
  });

  it('starts the shared Files pane reposition drag with one terminal beside it', () => {
    const windowTarget = new FakeEventTarget();
    const movePaneTo = vi.fn();
    const layout = {
      root: {
        type: 'split',
        id: 'split-files',
        orientation: 'row',
        ratio: 0.5,
        first: { type: 'leaf', id: 'leaf-terminal', threadId: 'thread-a' },
        second: { type: 'leaf', id: 'leaf-files', threadId: 'files-a' },
      },
      focusedLeafId: 'leaf-files',
    };
    const filesClasses = new Set<string>();
    const terminal = {
      id: 'thread-a',
      kind: 'shell',
      pane: {
        getBoundingClientRect: () => ({
          left: 0, right: 100, top: 0, bottom: 100, width: 100, height: 100,
        }),
      },
    };
    const filesPane = {
      id: 'files-a',
      kind: 'files',
      pane: {
        classList: {
          add: (name: string) => { filesClasses.add(name); },
          remove: (name: string) => { filesClasses.delete(name); },
        },
        getBoundingClientRect: () => ({
          left: 100, right: 200, top: 0, bottom: 100, width: 100, height: 100,
        }),
      },
    };
    const findThread = (id: string) => (id === terminal.id ? terminal : null);
    const canvasSurfaceById = (id: string) => {
      if (id === terminal.id) return terminal;
      if (id === filesPane.id) return filesPane;
      return null;
    };
    const canvasThreadIds = compileFunction<() => string[]>(
      functionSource('canvasThreadIds'),
      {
        activePaneLayout: () => layout,
        PsychePanes,
        findThread,
      },
    );
    const paneRepositionSurfaceIds = compileFunction<() => string[]>(
      functionSource('paneRepositionSurfaceIds'),
      {
        activePaneLayout: () => layout,
        effectivePaneRoot: (value: typeof layout) => value.root,
        PsychePanes,
        canvasSurfaceById,
      },
    );
    const paneElementAt = compileFunction<(
      clientX: number,
      clientY: number,
    ) => { thread: typeof terminal | typeof filesPane; rect: Record<string, number> } | null>(
      functionSource('paneElementAt'),
      {
        canvasThreadIds,
        paneRepositionSurfaceIds,
        canvasSurfaceById,
        findThread,
      },
    );
    const startPaneReposition = compileFunction<(
      surface: typeof filesPane,
      event: { button: number; pointerId: number; clientX: number; clientY: number },
    ) => void>(functionSource('startPaneReposition'), {
      terminalHost: {},
      window: windowTarget,
      document: { body: { classList: { add: () => undefined, remove: () => undefined } } },
      PANE_DRAG_THRESHOLD: 5,
      canvasThreadIds,
      paneRepositionSurfaceIds,
      paneElementAt,
      paneDropZone: () => 'left',
      showPaneDropIndicator: () => undefined,
      clearPaneDropIndicator: () => undefined,
      movePaneTo,
    });

    expect(canvasThreadIds()).toEqual([terminal.id]);
    expect(paneRepositionSurfaceIds()).toEqual([terminal.id, filesPane.id]);

    startPaneReposition(filesPane, {
      button: 0,
      pointerId: 9,
      clientX: 150,
      clientY: 50,
    });
    expect(windowTarget.listeners.get('pointermove')?.size || 0).toBe(1);

    windowTarget.dispatch('pointermove', {
      pointerId: 9,
      clientX: 40,
      clientY: 50,
    });
    windowTarget.dispatch('pointerup', { pointerId: 9 });

    expect(movePaneTo).toHaveBeenCalledWith(filesPane.id, terminal.id, 'left');
    expect(filesClasses.has('is-dragging')).toBe(false);
    expect(windowTarget.listeners.get('pointermove')?.size || 0).toBe(0);
  });

  it('delegates visible pane fitting to each keyed controller', () => {
    expect(mainJs).not.toMatch(/var visiblePaneFitFrame = 0;/);
    expect(mainJs).not.toMatch(/fitActiveTerm/);
    const fits: string[] = [];
    const scheduleTerminalPaneFits = compileFunction<() => void>(
      functionSource('scheduleTerminalPaneFits'),
      {
        state: {
          threads: [
            { terminalController: { scheduleFit: () => fits.push('thread-a') } },
            { terminalController: null },
            { terminalController: { scheduleFit: () => fits.push('thread-c') } },
          ],
        },
      },
    );
    scheduleTerminalPaneFits();
    expect(fits).toEqual(['thread-a', 'thread-c']);
  });

  it('keeps pane topology process-local and keys it by project and worktree', () => {
    expect(mainJs).toMatch(/var paneLayouts = new Map\(\);/);
    expect(mainJs).toMatch(/var paneCounter = 0n;/);
    expect(mainJs).toMatch(/var PANE_MINIMUMS = \{ width: 200, height: 137, separator: 6 \};/);
    expect(functionSource('paneLayoutKey')).toMatch(/projectId[\s\S]*worktreePath/);
    expect(functionSource('preparePanePlacement')).toMatch(/PsychePanes\.createLeaf/);
    expect(functionSource('preparePanePlacement')).toMatch(/PsychePanes\.insertRelative/);
    expect(functionSource('preparePanePlacement')).toMatch(/PsychePanes\.canFit/);
    expect(functionSource('detachThreadPane')).toMatch(/PsychePanes\.removeLeaf/);
    expect(functionSource('persistableProject')).not.toMatch(/paneLayouts|paneLeafId/);
    expect(mainJs).not.toMatch(/paneLeafId/);
  });

  it('reserves geometry before mutating the thread list', () => {
    const createThread = functionSource('createThread');
    expect(createThread).toMatch(/opts\.worktreePath \|\| launch\.cwd \|\| launch\.projectRoot/);
    expect(createThread).not.toMatch(/internalPaneRenderDepth/);
    expect(mainJs).not.toMatch(
      /internalPaneRenderDepth|beginPaneRenderFocusSuppression|endPaneRenderFocusSuppression/,
    );
    expect(createThread.indexOf('preparePanePlacement(')).toBeGreaterThan(-1);
    expect(createThread.indexOf('preparePanePlacement(')).toBeLessThan(
      createThread.indexOf('state.threads.push(thread)'),
    );
    expect(createThread).toMatch(/Not enough space for another terminal pane/);
    expect(createThread).toMatch(/commitPanePlacement\(placement\)[\s\S]*state\.threads\.push\(thread\)/);
  });

  it('mounts each xterm in a persistent labelled pane shell', () => {
    const mountTerminal = functionSource('mountTerminal');
    expect(mountTerminal).toMatch(/className = "terminal-pane"/);
    expect(mountTerminal).toMatch(/pane\.dataset\.threadId = thread\.id/);
    expect(mountTerminal).toMatch(/className = "terminal-pane-header"/);
    expect(mountTerminal).toMatch(/title\.id = "terminal-pane-title-" \+ thread\.id/);
    expect(mountTerminal).not.toContain('aria-labelledby');
    expect(mountTerminal).toMatch(/className = "terminal-pane-body"/);
    expect(mountTerminal).toMatch(/className = "term-instance"/);
    expect(mountTerminal).toMatch(/title = "Stop and close terminal"/);
    expect(mountTerminal).toMatch(/"Stop and close " \+ thread\.name/);
    expect(mountTerminal).toMatch(
      /thread\.pane = pane[\s\S]*thread\.host = container[\s\S]*renderPaneWorkspace\(\{ preserveTerminalFocus: false \}\)/,
    );
    expect(mountTerminal).not.toMatch(/terminalHost\.appendChild\(container\)/);
  });
});
