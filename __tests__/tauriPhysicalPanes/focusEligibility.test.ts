import { describe, expect, it } from 'vitest';
import {
  PsychePanes,
  functionSource,
  compileFunction,
  type FocusReportPolicy,
  type PaneFocusThread,
  createPaneFocusHarness,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('skips explicit target focus while the terminal canvas is hidden before RAF', async () => {
    const state = { activeProjectId: 'project', activeThreadId: null as string | null };
    const project = {
      id: 'project',
      lastActiveThreadId: null as string | null,
      selectedWorktreePath: null as string | null,
    };
    const thread = {
      id: 'thread-hidden-focus',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-hidden-focus' },
      term: { blur: () => undefined, focus: () => undefined },
    };
    const queued: Array<() => void> = [];
    const tokenCalls: Array<{ report: string; policy: FocusReportPolicy }> = [];
    let focusCalls = 0;
    const terminalHost = {
      hidden: false,
      contains: () => true,
    };
    thread.term = { blur: () => undefined, focus: () => { focusCalls += 1; } };

    const focusThread = compileFunction<(
      id: string,
      options?: { refreshStatus?: boolean },
    ) => Promise<boolean>>(functionSource('focusThread'), {
      findThread: (id: string) => (id === thread.id ? thread : null),
      showTerminalView: async () => true,
      focusedTerminalThreadForRender: () => null,
      markActiveSurface: () => undefined,
      state,
      findProject: () => project,
      activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
      paneLayoutFor: () => null,
      PsychePanes,
      renderPaneWorkspace: () => undefined,
      renderGitSurface: () => false,
      withTerminalFocusReportToken: (
        _thread: typeof thread,
        report: string,
        policy: FocusReportPolicy,
        action: () => void,
      ) => {
        tokenCalls.push({ report, policy });
        return action();
      },
      refreshSidebar: () => undefined,
      requestAnimationFrame: (callback: () => void) => {
        queued.push(callback);
      },
      scheduleTerminalPaneFits: () => undefined,
      isLiveThread: () => true,
      terminalHost,
      syncBrowserBounds: () => undefined,
      setProjectStatus: () => undefined,
      statusLevel: () => 'ok',
      refreshStatusController: () => undefined,
    });

    await expect(focusThread(thread.id)).resolves.toBe(true);
    expect(queued).toHaveLength(1);

    terminalHost.hidden = true;
    queued.shift()?.();

    expect(focusCalls).toBe(0);
    expect(tokenCalls).toEqual([]);
  });

  it('skips a superseded focus callback and never synthesizes blur for its target', async () => {
    const activeElement = { id: 'active-source' };
    const source: PaneFocusThread = {
      id: 'thread-a',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-a' },
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const targetB: PaneFocusThread = {
      id: 'thread-b',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-b' },
      host: { contains: () => false },
      term: null,
    };
    const targetC: PaneFocusThread = {
      id: 'thread-c',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-c' },
      host: { contains: () => false },
      term: null,
    };
    const harness = createPaneFocusHarness(
      [source, targetB, targetC],
      source.id,
      activeElement,
    );
    const events: string[] = [];
    source.term = {
      blur: () => {
        events.push(
          `blur:a:${harness.shouldSuppressTerminalData(source, '\x1b[O')}`,
        );
        harness.documentRef.activeElement = null;
      },
      focus: () => {
        events.push('focus:a');
      },
    };
    targetB.term = {
      blur: () => {
        events.push(
          `blur:b:${harness.shouldSuppressTerminalData(targetB, '\x1b[O')}`,
        );
      },
      focus: () => {
        events.push(
          `focus:b:${harness.shouldSuppressTerminalData(targetB, '\x1b[I')}`,
        );
      },
    };
    targetC.term = {
      blur: () => {
        events.push(
          `blur:c:${harness.shouldSuppressTerminalData(targetC, '\x1b[O')}`,
        );
      },
      focus: () => {
        events.push(
          `focus:c:${harness.shouldSuppressTerminalData(targetC, '\x1b[I')}`,
        );
      },
    };

    const focusB = harness.focusThread(targetB.id);
    const focusC = harness.focusThread(targetC.id);
    await expect(Promise.all([focusB, focusC])).resolves.toEqual([true, true]);
    expect(harness.queued).toHaveLength(2);

    harness.queued.splice(0).forEach((callback) => callback());
    expect(events).toEqual([
      'blur:a:false',
      'focus:c:false',
    ]);
    expect(harness.state.activeThreadId).toBe(targetC.id);
    expect(targetB.internalFocusReportTokens).toBeUndefined();
    expect(targetC.internalFocusReportTokens).toBeUndefined();
  });

  it('does not focus or grant a token to stale, closed, incomplete, or detached targets', async () => {
    const scenarios = [
      'inactive',
      'removed',
      'closing',
      'missing-term',
      'missing-pane',
      'detached',
    ] as const;

    for (const scenario of scenarios) {
      const source: PaneFocusThread = {
        id: `source-${scenario}`,
        kind: 'shell',
        projectId: 'project-a',
        worktreePath: '/repo',
        status: 'running',
        pane: { id: `pane-source-${scenario}` },
        host: { contains: () => false },
        term: { blur: () => undefined, focus: () => undefined },
      };
      const target: PaneFocusThread = {
        id: `target-${scenario}`,
        kind: 'shell',
        projectId: 'project-a',
        worktreePath: '/repo',
        status: 'running',
        pane: { id: `pane-target-${scenario}` },
        host: { contains: () => false },
        term: null,
      };
      const harness = createPaneFocusHarness([source, target], source.id);
      let focusCalls = 0;
      target.term = {
        blur: () => undefined,
        focus: () => {
          focusCalls += 1;
          harness.shouldSuppressTerminalData(target, '\x1b[I');
        },
      };

      await expect(harness.focusThread(target.id)).resolves.toBe(true);
      expect(harness.queued).toHaveLength(1);
      if (scenario === 'inactive') harness.state.activeThreadId = source.id;
      if (scenario === 'removed') harness.state.threads = [source];
      if (scenario === 'closing') target.closing = true;
      if (scenario === 'missing-term') target.term = null;
      if (scenario === 'missing-pane') target.pane = null;
      if (scenario === 'detached' && target.pane) {
        harness.attachedPanes.delete(target.pane);
      }

      harness.queued.shift()?.();
      expect(focusCalls, scenario).toBe(0);
      expect(target.internalFocusReportTokens, scenario).toBeUndefined();
    }
  });

  it('cleans rerender tokens while surfacing blur, render, and focus errors', () => {
    const activeElement = { id: 'active-source' };
    const blurThread: PaneFocusThread = {
      id: 'thread-blur-error',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-blur-error' },
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const blurHarness = createPaneFocusHarness(
      [blurThread],
      blurThread.id,
      activeElement,
    );
    const blurError = new Error('blur failed');
    let blurReplaceCalls = 0;
    blurThread.term = {
      blur: () => { throw blurError; },
      focus: () => undefined,
    };
    blurHarness.terminalHost.replaceChildren = () => {
      blurReplaceCalls += 1;
    };

    expect(() => blurHarness.renderPaneWorkspace()).toThrow(blurError);
    expect(blurReplaceCalls).toBe(0);
    expect(blurThread.internalFocusReportTokens).toBeUndefined();
    expect(blurHarness.shouldSuppressTerminalData(blurThread, '\x1b[O')).toBe(false);
    expect(blurHarness.queued).toHaveLength(1);
    blurHarness.queued.shift()?.();
    expect(blurThread.internalFocusReportTokens).toBeUndefined();

    const renderThread: PaneFocusThread = {
      id: 'thread-render-error',
      kind: 'shell',
      projectId: 'project-a',
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-render-error' },
      host: { contains: (node: unknown) => node === activeElement },
      term: null,
    };
    const renderHarness = createPaneFocusHarness(
      [renderThread],
      renderThread.id,
      activeElement,
    );
    const renderError = new Error('replace failed');
    const focusError = new Error('focus failed');
    renderThread.term = {
      blur: () => {
        expect(
          renderHarness.shouldSuppressTerminalData(renderThread, '\x1b[O'),
        ).toBe(true);
      },
      focus: () => { throw focusError; },
    };
    renderHarness.terminalHost.replaceChildren = () => {
      throw renderError;
    };

    expect(() => renderHarness.renderPaneWorkspace()).toThrow(renderError);
    expect(renderThread.internalFocusReportTokens).toBeUndefined();
    expect(renderHarness.queued).toHaveLength(1);
    expect(() => renderHarness.queued.shift()?.()).toThrow(focusError);
    expect(renderThread.internalFocusReportTokens).toBeUndefined();
    expect(renderHarness.shouldSuppressTerminalData(renderThread, '\x1b[I')).toBe(false);
  });

  it('uses the shared accessible-name fallback for terminal, Web, and tool panes', () => {
    for (const mount of ['mountTerminal', 'mountBrowserPane', 'mountToolPane']) {
      const source = functionSource(mount);
      expect(source).not.toContain('aria-labelledby');
      expect(source).toMatch(
        /thread\.pane = pane[\s\S]*thread\.paneTitle = title[\s\S]*syncThreadPaneMetadata\(thread\)/,
      );
    }
    expect(functionSource('syncThreadPaneMetadata')).toMatch(
      /applyPaneStatus\(thread\.pane, thread\.status\)[\s\S]*thread\.pane\.setAttribute\(\s*"aria-label"/,
    );
  });

  it('focuses from pane chrome without duplicating body focus or racing close', () => {
    const thread = { id: 'thread-a' };
    const bodyTarget = { id: 'body-target' };
    const closeTarget = { id: 'close-target' };
    const headerTarget = { id: 'header-target', closest: () => null };
    // Any other header button — focusing on its pointerdown would detach the
    // pane before pointerup and swallow the click it was about to receive.
    const spanTarget = { id: 'span-target', closest: (sel: string) => sel === 'button' ? spanTarget : null };
    const body = { contains: (target: unknown) => target === bodyTarget };
    const close = { contains: (target: unknown) => target === closeTarget };
    const state = { activeThreadId: 'thread-b' };
    const focused: string[] = [];
    const handlePanePointerDown = compileFunction<(
      value: typeof thread,
      bodyElement: typeof body,
      closeElement: typeof close,
      event: { target: unknown },
    ) => void>(functionSource('handlePanePointerDown'), {
      state,
      focusThread: (id: string) => { focused.push(id); },
    });

    handlePanePointerDown(thread, body, close, { target: bodyTarget });
    handlePanePointerDown(thread, body, close, { target: closeTarget });
    handlePanePointerDown(thread, body, close, { target: spanTarget });
    expect(focused).toEqual([]);
    handlePanePointerDown(thread, body, close, { target: headerTarget });
    expect(focused).toEqual([thread.id]);
  });
});
