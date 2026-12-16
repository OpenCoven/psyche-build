import { describe, expect, it } from 'vitest';
import {
  mainJs,
  functionSource,
  compileFunction,
  compileFunctionWithState,
} from './fixtures.js';

describe('Tauri agent picker', () => {
  it('wraps picker keyboard selection', () => {
    const nextAgentPickerIndex = compileFunction<
      (current: number, delta: number, count: number) => number
    >(functionSource('nextAgentPickerIndex'), {});

    expect(nextAgentPickerIndex(0, -1, 5)).toBe(4);
    expect(nextAgentPickerIndex(4, 1, 5)).toBe(0);
    expect(nextAgentPickerIndex(2, 1, 5)).toBe(3);
  });

  it('opens the picker by closing the session context menu, resetting selection, and focusing the list', () => {
    const overlay = { hidden: true };
    const previousFocus = { id: 'before-picker' };
    let renderCalls = 0;
    let focusCalls = 0;
    let closeSessionContextMenuCalls = 0;
    const controller = compileFunctionWithState<() => boolean>(
      functionSource('openAgentPicker'),
      {
        document: { activeElement: previousFocus },
        agentPickerOpen: () => false,
        renderAgentPicker: () => { renderCalls += 1; },
        focusAgentPickerList: () => { focusCalls += 1; },
        setHelpOpen: () => undefined,
        closeNewPaneMenu: () => undefined,
        closeScopeMenu: () => undefined,
        closeSessionContextMenu: () => { closeSessionContextMenuCalls += 1; },
        refreshCovenLaunchCapabilities: async () => undefined,
      },
      {
        agentPickerOverlayEl: overlay,
        dirtyFileDialogEl: { open: false },
        agentPickerListEl: { focus: () => { throw new Error('focus should route through focusAgentPickerList'); } },
        agentPickerIndex: 4,
        agentPickerPreviousFocus: null,
      },
    );

    expect(controller.fn()).toBe(true);
    expect(controller.snapshot().agentPickerIndex).toBe(0);
    expect(renderCalls).toBe(1);
    expect(focusCalls).toBe(1);
    expect(closeSessionContextMenuCalls).toBe(1);
    expect(overlay.hidden).toBe(false);
    expect(controller.snapshot().agentPickerPreviousFocus).toBe(previousFocus);
  });

  it('refuses to open the picker while the native dirty-file dialog owns modality', () => {
    const overlay = { hidden: true };
    const originalFocus = { id: 'existing-focus' };
    const preservedFocus = { id: 'previous-picker-focus' };
    const calls: string[] = [];
    const controller = compileFunctionWithState<() => boolean>(
      functionSource('openAgentPicker'),
      {
        document: { activeElement: originalFocus },
        agentPickerOpen: () => false,
        renderAgentPicker: () => { calls.push('render'); },
        focusAgentPickerList: () => { calls.push('focus'); },
        setHelpOpen: () => { calls.push('help'); },
        closeNewPaneMenu: () => { calls.push('new-pane'); },
        closeScopeMenu: () => { calls.push('scope'); },
        closeSessionContextMenu: () => { calls.push('context-menu'); },
      },
      {
        agentPickerOverlayEl: overlay,
        dirtyFileDialogEl: { open: true },
        agentPickerListEl: { focus: () => { throw new Error('picker should not focus'); } },
        agentPickerIndex: 3,
        agentPickerPreviousFocus: preservedFocus,
      },
    );

    expect(controller.fn()).toBe(false);
    expect(calls).toEqual([]);
    expect(overlay.hidden).toBe(true);
    expect(controller.snapshot().agentPickerIndex).toBe(3);
    expect(controller.snapshot().agentPickerPreviousFocus).toBe(preservedFocus);
  });

  it('routes exact D/F shortcuts and preserves picker list keyboard controls', () => {
    const documentShortcutIndex = mainJs.indexOf('async function routeGlobalShortcut(e) {');
    const modalRouteIndex = mainJs.indexOf('if (routeAgentPickerModalKeydown(e)) return;');
    const commandDIndex = mainJs.indexOf('String(e.key).toLowerCase() === "d"');
    const commandFIndex = mainJs.indexOf('String(e.key).toLowerCase() === "f"');
    const commandOIndex = mainJs.indexOf('if (e.key === "o")');
    const commandWIndex = mainJs.indexOf('if (e.key === "w")');
    const commandBIndex = mainJs.indexOf('e.code === "KeyB"');
    expect(modalRouteIndex).toBeGreaterThan(documentShortcutIndex);
    expect(commandDIndex).toBeGreaterThan(-1);
    expect(commandDIndex).toBeGreaterThan(modalRouteIndex);
    expect(commandDIndex).toBeLessThan(commandOIndex);
    expect(commandFIndex).toBeGreaterThan(-1);
    expect(commandFIndex).toBeGreaterThan(commandWIndex);
    expect(commandFIndex).toBeLessThan(commandBIndex);
    const pickerShortcutBlock = mainJs.slice(commandDIndex, commandDIndex + 200);
    expect(pickerShortcutBlock).toContain('if (openAgentPicker()) e.preventDefault();');
    const composerShortcutBlock = mainJs.slice(commandFIndex, commandFIndex + 220);
    expect(composerShortcutBlock).toContain('commandInput.focus();');
    expect(composerShortcutBlock).toContain('openPalette("/", true);');
    expect(composerShortcutBlock).toContain('e.preventDefault();');
    expect(composerShortcutBlock).toContain('return;');

    expect(mainJs).toContain('agentPickerListEl.addEventListener("keydown", handleAgentPickerListKeydown)');
    const listKeydownSource = functionSource('handleAgentPickerListKeydown');
    expect(listKeydownSource).toContain('event.key === "Tab"');
    expect(listKeydownSource).toContain('event.key === "ArrowDown"');
    expect(listKeydownSource).toContain('event.key === "ArrowUp"');
    expect(listKeydownSource).toContain('event.key === "Home"');
    expect(listKeydownSource).toContain('event.key === "End"');
    expect(listKeydownSource).toContain('event.key === "Enter"');
    expect(listKeydownSource).toContain('event.key === "Escape"');
  });

  it('routes exact D and F shortcuts in the global handler', async () => {
    const calls = {
      picker: 0,
      focus: 0,
      palette: [] as Array<[string, boolean]>,
    };
    const routeGlobalShortcut = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
      }
    ) => Promise<void> | void>(
      functionSource('routeGlobalShortcut'),
      {
        routeAgentPickerModalKeydown: () => false,
        routeGitPaneShortcut: () => false,
        routeFilesShortcut: () => false,
        handleExplicitFileSave: async () => undefined,
        createTerminalPane: async () => { throw new Error('terminal shortcut should not run'); },
        openAgentPicker: () => { calls.picker += 1; return true; },
        openProjectPicker: () => { throw new Error('project shortcut should not run'); },
        openPalette: (query: string, force: boolean) => { calls.palette.push([query, force]); },
        commandInput: { focus: () => { calls.focus += 1; } },
        state: { activeFileId: null, activeProjectId: null },
        switchTab: async () => { throw new Error('tab shortcut should not run'); },
        focusThread: async () => { throw new Error('thread shortcut should not run'); },
        activateFileTab: async () => { throw new Error('file tab shortcut should not run'); },
        setActiveProject: async () => { throw new Error('project switch shortcut should not run'); },
        closeFileTab: async () => { throw new Error('close-file shortcut should not run'); },
        removeProject: async () => { throw new Error('close-project shortcut should not run'); },
        canvasThreadIds: () => [],
        isTextEntryTarget: () => false,
      },
    );

    async function dispatch(overrides: Record<string, unknown>) {
      let prevented = 0;
      await routeGlobalShortcut({
        key: 'd',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => { prevented += 1; },
        ...overrides,
      });
      return prevented;
    }

    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      calls.picker = 0;
      calls.focus = 0;
      calls.palette = [];
      expect(await dispatch({ key: 'd', ...modifier })).toBe(1);
      expect(calls).toEqual({ picker: 1, focus: 0, palette: [] });
    }

    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      calls.picker = 0;
      calls.focus = 0;
      calls.palette = [];
      expect(await dispatch({ key: 'f', ...modifier })).toBe(1);
      expect(calls).toEqual({ picker: 0, focus: 1, palette: [['/', true]] });
    }
  });

  it('does not prevent default when the picker declines exact D', async () => {
    let openCalls = 0;
    const routeGlobalShortcut = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
      }
    ) => Promise<void> | void>(
      functionSource('routeGlobalShortcut'),
      {
        routeAgentPickerModalKeydown: () => false,
        routeGitPaneShortcut: () => false,
        routeFilesShortcut: () => false,
        handleExplicitFileSave: async () => undefined,
        createTerminalPane: async () => { throw new Error('terminal shortcut should not run'); },
        openAgentPicker: () => { openCalls += 1; return false; },
        openProjectPicker: () => { throw new Error('project shortcut should not run'); },
        openPalette: () => { throw new Error('composer shortcut should not run'); },
        commandInput: { focus: () => { throw new Error('composer focus should not run'); } },
        state: { activeFileId: null, activeProjectId: null },
        switchTab: async () => { throw new Error('tab shortcut should not run'); },
        focusThread: async () => { throw new Error('thread shortcut should not run'); },
        activateFileTab: async () => { throw new Error('file tab shortcut should not run'); },
        setActiveProject: async () => { throw new Error('project switch shortcut should not run'); },
        closeFileTab: async () => { throw new Error('close-file shortcut should not run'); },
        removeProject: async () => { throw new Error('close-project shortcut should not run'); },
        canvasThreadIds: () => [],
        isTextEntryTarget: () => false,
      },
    );

    let prevented = 0;
    await routeGlobalShortcut({
      key: 'd',
      metaKey: true,
      preventDefault: () => { prevented += 1; },
    });

    expect(openCalls).toBe(1);
    expect(prevented).toBe(0);
  });

  it('does not route P, K, or modified D/F shortcuts in the global handler', async () => {
    const calls = {
      picker: 0,
      focus: 0,
      palette: [] as Array<[string, boolean]>,
    };
    const routeGlobalShortcut = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
      }
    ) => Promise<void> | void>(
      functionSource('routeGlobalShortcut'),
      {
        routeAgentPickerModalKeydown: () => false,
        routeGitPaneShortcut: () => false,
        routeFilesShortcut: () => false,
        handleExplicitFileSave: async () => undefined,
        createTerminalPane: async () => { throw new Error('terminal shortcut should not run'); },
        openAgentPicker: () => { calls.picker += 1; return true; },
        openProjectPicker: () => { throw new Error('project shortcut should not run'); },
        openPalette: (query: string, force: boolean) => { calls.palette.push([query, force]); },
        commandInput: { focus: () => { calls.focus += 1; } },
        state: { activeFileId: null, activeProjectId: null },
        switchTab: async () => { throw new Error('tab shortcut should not run'); },
        focusThread: async () => { throw new Error('thread shortcut should not run'); },
        activateFileTab: async () => { throw new Error('file tab shortcut should not run'); },
        setActiveProject: async () => { throw new Error('project switch shortcut should not run'); },
        closeFileTab: async () => { throw new Error('close-file shortcut should not run'); },
        removeProject: async () => { throw new Error('close-project shortcut should not run'); },
        canvasThreadIds: () => [],
        isTextEntryTarget: () => false,
      },
    );

    async function dispatch(overrides: Record<string, unknown>) {
      let prevented = 0;
      await routeGlobalShortcut({
        key: 'p',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => { prevented += 1; },
        ...overrides,
      });
      return prevented;
    }

    for (const event of [
      { key: 'p', metaKey: true },
      { key: 'p', ctrlKey: true },
      { key: 'k', metaKey: true },
      { key: 'k', ctrlKey: true },
      { key: 'd', metaKey: true, altKey: true },
      { key: 'd', ctrlKey: true, shiftKey: true },
      { key: 'f', metaKey: true, altKey: true },
      { key: 'f', ctrlKey: true, shiftKey: true },
    ]) {
      calls.picker = 0;
      calls.focus = 0;
      calls.palette = [];
      expect(await dispatch(event)).toBe(0);
      expect(calls).toEqual({ picker: 0, focus: 0, palette: [] });
    }
  });

  it('routes Git only from an unmodified Command-G outside text and modal contexts', () => {
    const source = [
      'isTextEntryTarget', 'gitPaneShortcutBlocked', 'routeGitPaneShortcut',
    ].map(functionSource).join('\n');
    let opened = 0;
    let dirtyDialog = { open: false };
    const routeGitPaneShortcut = Function(
      'openOrFocusGitPane', 'dirtyFileDialogEl', 'agentPickerOpen', 'helpOverlayEl',
      `"use strict"; ${source}; return routeGitPaneShortcut;`,
    )(
      async () => { opened += 1; return { id: 'git' }; },
      dirtyDialog,
      () => false,
      { hidden: true },
    ) as (event: {
      key: string;
      metaKey?: boolean;
      ctrlKey?: boolean;
      altKey?: boolean;
      shiftKey?: boolean;
      target?: { tagName?: string; isContentEditable?: boolean };
      preventDefault: () => void;
    }) => boolean;
    const event = (overrides: Record<string, unknown> = {}) => {
      let prevented = 0;
      return {
        value: {
          key: 'g', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false,
          target: { tagName: 'DIV' },
          preventDefault: () => { prevented += 1; },
          ...overrides,
        },
        prevented: () => prevented,
      };
    };

    const commandG = event();
    expect(routeGitPaneShortcut(commandG.value)).toBe(true);
    expect(opened).toBe(1);
    expect(commandG.prevented()).toBe(1);

    for (const overrides of [
      { metaKey: false, ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
      { target: { tagName: 'INPUT' } },
      { target: { tagName: 'DIV', isContentEditable: true } },
    ]) {
      const ignored = event(overrides);
      expect(routeGitPaneShortcut(ignored.value)).toBe(false);
      expect(ignored.prevented()).toBe(0);
    }
    dirtyDialog.open = true;
    const modal = event();
    expect(routeGitPaneShortcut(modal.value)).toBe(false);
    expect(modal.prevented()).toBe(0);
    expect(opened).toBe(1);
  });

  it('prevents existing Command shortcuts before later keydown listeners observe the event', async () => {
    const routeGlobalShortcut = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        code?: string;
        preventDefault: () => void;
      },
    ) => Promise<unknown>>(
      functionSource('routeGlobalShortcut'),
      {
        routeAgentPickerModalKeydown: () => false,
        routeGitPaneShortcut: () => false,
        filesPaneHasCanvasFocus: () => false,
        routeFilesShortcut: () => false,
        handleExplicitFileSave: (event: { preventDefault: () => void }) => {
          event.preventDefault();
          return Promise.resolve();
        },
        createTerminalPane: () => Promise.resolve(),
        openAgentPicker: () => false,
        openProjectPicker: () => undefined,
        state: { activeFileId: null, activeProjectId: 'project', projects: [] },
        closeFileTab: () => Promise.resolve(),
        removeProject: () => Promise.resolve(),
        commandInput: { focus: () => undefined },
        openPalette: () => undefined,
        toggleSidebar: () => undefined,
        canvasThreadIds: () => [],
        focusThread: () => Promise.resolve(),
        switchTab: () => Promise.resolve(),
        projectFiles: () => [],
        activateFileTab: () => Promise.resolve(),
        setActiveProject: () => Promise.resolve(),
      },
    );
    const observed: Array<{ key: string; prevented: boolean }> = [];
    async function dispatch(key: string, extra: Record<string, unknown> = {}) {
      let prevented = false;
      const event = {
        key, metaKey: true, ctrlKey: false, altKey: false, shiftKey: false,
        preventDefault: () => { prevented = true; },
        ...extra,
      };
      const inFlight = routeGlobalShortcut(event);
      // This is the next document listener in the same dispatch, before the
      // promise continuation/microtask gets a chance to run.
      observed.push({ key, prevented });
      await inFlight;
    }

    await dispatch('s');
    await dispatch('t');
    await dispatch('w');
    expect(observed).toEqual([
      { key: 's', prevented: false },
      { key: 't', prevented: true },
      { key: 'w', prevented: true },
    ]);
  });

  it('prevents and dispatches non-Files shortcuts synchronously while Files owns focus', async () => {
    let prevented = false;
    let terminalCreates = 0;
    const routeFilesShortcut = compileFunction<(event: Record<string, unknown>) => boolean>(
      functionSource('routeFilesShortcut'),
      {
        filesPaneHasCanvasFocus: () => true,
      },
    );
    const routeGlobalShortcut = compileFunction<(event: Record<string, unknown>) => Promise<unknown>>(
      functionSource('routeGlobalShortcut'),
      {
        routeAgentPickerModalKeydown: () => false,
        routeGitPaneShortcut: () => false,
        filesPaneHasCanvasFocus: () => true,
        routeFilesShortcut,
        createTerminalPane: () => { terminalCreates += 1; return Promise.resolve(); },
        openAgentPicker: () => false,
        openProjectPicker: () => undefined,
        state: { activeProjectId: 'project', projects: [] },
        removeProject: () => Promise.resolve(),
        commandInput: { focus: () => undefined },
        openPalette: () => undefined,
        toggleSidebar: () => undefined,
        canvasThreadIds: () => [],
        focusThread: () => Promise.resolve(),
        switchTab: () => Promise.resolve(),
        setActiveProject: () => Promise.resolve(),
      },
    );
    const inFlight = routeGlobalShortcut({
      key: 't', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false,
      preventDefault: () => { prevented = true; },
    });

    expect(prevented).toBe(true);
    expect(terminalCreates).toBe(1);
    await inFlight;
  });

  it('stops propagation for picker-owned keys, especially Escape', () => {
    let renderCalls = 0;
    let launchCalls = 0;
    let closeCalls = 0;
    let focusCalls = 0;
    const consumeEvents: string[] = [];
    const controller = compileFunctionWithState<
      (
        event: {
          key: string;
          preventDefault: () => void;
          stopImmediatePropagation: () => void;
        }
      ) => boolean
    >(
      functionSource('handleAgentPickerListKeydown'),
      {
        agentLaunchOptions: () => [
          { id: 'coven-code' },
          { id: 'copilot' },
          { id: 'codex' },
        ],
        nextAgentPickerIndex: (current: number, delta: number, count: number) =>
          (((current + delta) % count) + count) % count,
        renderAgentPicker: () => { renderCalls += 1; },
        focusAgentPickerList: () => { focusCalls += 1; },
        launchSelectedAgent: () => { launchCalls += 1; },
        closeAgentPicker: () => { closeCalls += 1; },
        consumeAgentPickerKey: (
          event: {
            key: string;
            preventDefault: () => void;
            stopImmediatePropagation: () => void;
          }
        ) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          consumeEvents.push(event.key);
        },
      },
      { agentPickerIndex: 1 },
    );

    const makeEvent = (key: string) => {
      const calls = { prevented: 0, immediateStopped: 0 };
      return {
        event: {
          key,
          preventDefault: () => { calls.prevented += 1; },
          stopImmediatePropagation: () => { calls.immediateStopped += 1; },
        },
        calls,
      };
    };

    const down = makeEvent('ArrowDown');
    expect(controller.fn(down.event)).toBe(true);
    expect(down.calls).toEqual({ prevented: 1, immediateStopped: 1 });
    expect(controller.snapshot().agentPickerIndex).toBe(2);

    const tab = makeEvent('Tab');
    expect(controller.fn(tab.event)).toBe(true);
    expect(tab.calls).toEqual({ prevented: 1, immediateStopped: 1 });

    const enter = makeEvent('Enter');
    expect(controller.fn(enter.event)).toBe(true);
    expect(enter.calls).toEqual({ prevented: 1, immediateStopped: 1 });

    const escape = makeEvent('Escape');
    expect(controller.fn(escape.event)).toBe(true);
    expect(escape.calls).toEqual({ prevented: 1, immediateStopped: 1 });

    expect(renderCalls).toBe(1);
    expect(focusCalls).toBe(1);
    expect(launchCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(consumeEvents).toEqual(['ArrowDown', 'Tab', 'Enter', 'Escape']);
  });

  it('routes modal Tab and Shift-Tab back into the picker listbox', () => {
    let focusCalls = 0;
    const consumeEvents: string[] = [];
    const controller = compileFunctionWithState<(
      event: {
        key: string;
        shiftKey?: boolean;
        preventDefault: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('handleAgentPickerListKeydown'),
      {
        agentLaunchOptions: () => [
          { id: 'coven-code' },
          { id: 'copilot' },
        ],
        nextAgentPickerIndex: (current: number, delta: number, count: number) =>
          (((current + delta) % count) + count) % count,
        renderAgentPicker: () => undefined,
        focusAgentPickerList: () => { focusCalls += 1; },
        launchSelectedAgent: () => undefined,
        closeAgentPicker: () => undefined,
        consumeAgentPickerKey: (
          event: {
            key: string;
            preventDefault: () => void;
            stopImmediatePropagation: () => void;
          }
        ) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          consumeEvents.push(event.key);
        },
      },
      { agentPickerIndex: 0 },
    );

    const makeEvent = (shiftKey = false) => {
      const calls = { prevented: 0, immediateStopped: 0 };
      return {
        event: {
          key: 'Tab',
          shiftKey,
          preventDefault: () => { calls.prevented += 1; },
          stopImmediatePropagation: () => { calls.immediateStopped += 1; },
        },
        calls,
      };
    };

    const tab = makeEvent(false);
    expect(controller.fn(tab.event)).toBe(true);
    expect(tab.calls).toEqual({ prevented: 1, immediateStopped: 1 });

    const shiftTab = makeEvent(true);
    expect(controller.fn(shiftTab.event)).toBe(true);
    expect(shiftTab.calls).toEqual({ prevented: 1, immediateStopped: 1 });
    expect(focusCalls).toBe(2);
    expect(consumeEvents).toEqual(['Tab', 'Tab']);
  });

  it('suppresses background modifier shortcuts while the picker is open', () => {
    const opened: string[] = [];
    const consumed: string[] = [];
    const controller = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => true,
        openAgentPicker: () => { opened.push('picker'); },
        handleAgentPickerListKeydown: () => false,
        consumeAgentPickerKey: (
          event: {
            key: string;
            preventDefault: () => void;
            stopImmediatePropagation: () => void;
          }
        ) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          consumed.push(event.key);
        },
        dirtyFileDialogEl: { open: false },
      },
    );

    const calls = { prevented: 0, immediateStopped: 0 };
    expect(controller({
      key: 't',
      metaKey: true,
      preventDefault: () => { calls.prevented += 1; },
      stopImmediatePropagation: () => { calls.immediateStopped += 1; },
    })).toBe(true);

    expect(calls).toEqual({ prevented: 1, immediateStopped: 1 });
    expect(consumed).toEqual(['t']);
    expect(opened).toEqual([]);
  });

  it('does not intercept keys when the picker is closed', () => {
    const controller = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => false,
        openAgentPicker: () => { throw new Error('picker is closed'); },
        handleAgentPickerListKeydown: () => { throw new Error('picker is closed'); },
        consumeAgentPickerKey: () => { throw new Error('picker is closed'); },
      },
    );

    expect(controller({
      key: 't',
      metaKey: true,
      preventDefault: () => undefined,
      stopImmediatePropagation: () => undefined,
    })).toBe(false);
  });

  it('does not hijack dirty-file dialog keys when a native dialog is open', () => {
    const controller = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => true,
        openAgentPicker: () => { throw new Error('native dialogs must block picker resets'); },
        handleAgentPickerListKeydown: () => { throw new Error('native dialogs must keep their own key handling'); },
        consumeAgentPickerKey: () => { throw new Error('native dialogs must retain input'); },
        dirtyFileDialogEl: { open: true },
      },
    );

    expect(controller({
      key: 'Escape',
      preventDefault: () => undefined,
      stopImmediatePropagation: () => undefined,
    })).toBe(false);
  });

  it('keeps exact primary-modified D as a modal reset-and-refocus shortcut', () => {
    const opened: string[] = [];
    const consumed: string[] = [];
    const controller = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => true,
        openAgentPicker: () => { opened.push('picker'); return true; },
        handleAgentPickerListKeydown: () => false,
        consumeAgentPickerKey: (
          event: {
            key: string;
            preventDefault: () => void;
            stopImmediatePropagation: () => void;
          }
        ) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          consumed.push(event.key);
        },
        dirtyFileDialogEl: { open: false },
      },
    );

    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      const calls = { prevented: 0, immediateStopped: 0 };
      expect(controller({
        key: 'd',
        altKey: false,
        shiftKey: false,
        ...modifier,
        preventDefault: () => { calls.prevented += 1; },
        stopImmediatePropagation: () => { calls.immediateStopped += 1; },
      })).toBe(true);
      expect(calls).toEqual({ prevented: 1, immediateStopped: 1 });
    }

    expect(consumed).toEqual(['d', 'd']);
    expect(opened).toEqual(['picker', 'picker']);
  });

  it('does not reopen the picker for P or modified D while the modal is open', () => {
    const opened: string[] = [];
    const consumed: string[] = [];
    const controller = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        preventDefault: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => true,
        openAgentPicker: () => { opened.push('picker'); return true; },
        handleAgentPickerListKeydown: () => false,
        consumeAgentPickerKey: (
          event: {
            key: string;
            preventDefault: () => void;
            stopImmediatePropagation: () => void;
          }
        ) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          consumed.push(event.key);
        },
        dirtyFileDialogEl: { open: false },
      },
    );

    for (const event of [
      { key: 'p', metaKey: true },
      { key: 'p', ctrlKey: true },
      { key: 'd', metaKey: true, altKey: true },
      { key: 'd', ctrlKey: true, shiftKey: true },
    ]) {
      const calls = { prevented: 0, immediateStopped: 0 };
      expect(controller({
        preventDefault: () => { calls.prevented += 1; },
        stopImmediatePropagation: () => { calls.immediateStopped += 1; },
        ...event,
      })).toBe(true);
      expect(calls).toEqual({ prevented: 1, immediateStopped: 1 });
    }

    expect(opened).toEqual([]);
    expect(consumed).toEqual(['p', 'p', 'd', 'd']);
  });

  it('blocks later same-document keydown listeners only while the picker is open', () => {
    const consumeAgentPickerKey = compileFunction<
      (
        event: {
          preventDefault: () => void;
          stopPropagation: () => void;
          stopImmediatePropagation: () => void;
        }
      ) => void
    >(functionSource('consumeAgentPickerKey'), {});

    const openRouter = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        preventDefault: () => void;
        stopPropagation: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => true,
        openAgentPicker: () => false,
        handleAgentPickerListKeydown: () => false,
        consumeAgentPickerKey,
        dirtyFileDialogEl: { open: false },
      },
    );

    const closedRouter = compileFunction<(
      event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        preventDefault: () => void;
        stopPropagation: () => void;
        stopImmediatePropagation: () => void;
      }
    ) => boolean>(
      functionSource('routeAgentPickerModalKeydown'),
      {
        agentPickerOpen: () => false,
        openAgentPicker: () => false,
        handleAgentPickerListKeydown: () => false,
        consumeAgentPickerKey,
        dirtyFileDialogEl: { open: false },
      },
    );

    const dispatchDocumentKeydown = (
      router: (event: {
        key: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        preventDefault: () => void;
        stopPropagation: () => void;
        stopImmediatePropagation: () => void;
      }) => boolean,
    ) => {
      let helpCalls = 0;
      const calls = { prevented: 0, stopped: 0, immediateStopped: 0 };
      const event = {
        key: '?',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        immediateStopped: false,
        preventDefault: () => { calls.prevented += 1; },
        stopPropagation: () => { calls.stopped += 1; },
        stopImmediatePropagation: () => {
          calls.immediateStopped += 1;
          event.immediateStopped = true;
        },
      };
      const listeners = [
        () => { router(event); },
        () => { helpCalls += 1; },
      ];

      for (const listener of listeners) {
        listener();
        if (event.immediateStopped) break;
      }

      return { helpCalls, calls };
    };

    expect(dispatchDocumentKeydown(openRouter)).toEqual({
      helpCalls: 0,
      calls: { prevented: 1, stopped: 0, immediateStopped: 1 },
    });
    expect(dispatchDocumentKeydown(closedRouter)).toEqual({
      helpCalls: 1,
      calls: { prevented: 0, stopped: 0, immediateStopped: 0 },
    });
  });
});
