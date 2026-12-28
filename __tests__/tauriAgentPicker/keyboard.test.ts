import { describe, expect, it } from 'vitest';
import {
  functionSource,
  compileFunction,
} from './fixtures.js';

// New sessions are shells only for now, so nothing in the window starts an
// agent. These tests hold the kept launch path and its recovery to their
// contract, so that a launch surface can come back on top of it.
describe('Tauri session launch', () => {

  it('leaves A, D, P, K, and modified F to the focused pane', async () => {
    const calls = {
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
        routeGitPaneShortcut: () => false,
        isTerminalInput: (target: { classList?: { contains: (name: string) => boolean } } | undefined) =>
          Boolean(target && target.classList && target.classList.contains('xterm-helper-textarea')),
        routeFilesShortcut: () => false,
        handleExplicitFileSave: async () => undefined,
        createTerminalPane: async () => { throw new Error('terminal shortcut should not run'); },
        openAddProject: () => { throw new Error('project shortcut should not run'); },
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
      { key: 'a', code: 'KeyA', metaKey: true },
      { key: 'a', code: 'KeyA', ctrlKey: true },
      { key: 'd', code: 'KeyD', metaKey: true },
      { key: 'd', code: 'KeyD', ctrlKey: true },
      { key: 'f', metaKey: true, altKey: true },
      { key: 'f', ctrlKey: true, shiftKey: true },
    ]) {
      calls.focus = 0;
      calls.palette = [];
      expect(await dispatch(event)).toBe(0);
      expect(calls).toEqual({ focus: 0, palette: [] });
    }
  });

  it('routes Git only from an unmodified Command-G outside text and modal contexts', () => {
    const source = [
      'isTextEntryTarget', 'isTerminalInput', 'gitPaneShortcutBlocked', 'routeGitPaneShortcut',
    ].map(functionSource).join('\n');
    let opened = 0;
    let dirtyDialog = { open: false };
    const routeGitPaneShortcut = Function(
      'openOrFocusGitPane', 'dirtyFileDialogEl', 'helpOverlayEl',
      `"use strict"; ${source}; return routeGitPaneShortcut;`,
    )(
      async () => { opened += 1; return { id: 'git' }; },
      dirtyDialog,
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

    // A terminal has focus most of the time, through a text area of its own.
    const terminal = event({
      target: { tagName: 'TEXTAREA', classList: { contains: (name: string) => name === 'xterm-helper-textarea' } },
    });
    expect(routeGitPaneShortcut(terminal.value)).toBe(true);
    expect(opened).toBe(2);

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
    expect(opened).toBe(2);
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
        routeGitPaneShortcut: () => false,
        isTerminalInput: (target: { classList?: { contains: (name: string) => boolean } } | undefined) =>
          Boolean(target && target.classList && target.classList.contains('xterm-helper-textarea')),
        filesPaneHasCanvasFocus: () => false,
        routeFilesShortcut: () => false,
        handleExplicitFileSave: (event: { preventDefault: () => void }) => {
          event.preventDefault();
          return Promise.resolve();
        },
        createTerminalPane: () => Promise.resolve(),
        openAddProject: () => undefined,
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

  it('leaves Control-key combinations typed in a terminal to the shell, except Control-T and Control-1 to 9', async () => {
    // ⌃W deletes a word in a shell. It once closed the whole project from a
    // terminal, stopping every one of its sessions; ⌃B, ⌃F, ⌃O, ⌃[ and ⌃]
    // were taken from the shell the same way.
    const calls: string[] = [];
    const never = (name: string) => async () => { throw new Error(`${name} must not run for a terminal Control key`); };
    const terminal = { classList: { contains: (name: string) => name === 'xterm-helper-textarea' }, tagName: 'TEXTAREA' };
    const routeGlobalShortcut = compileFunction<(event: Record<string, unknown>) => Promise<unknown>>(
      functionSource('routeGlobalShortcut'),
      {
        isTerminalInput: (target: { classList?: { contains: (name: string) => boolean } }) =>
          Boolean(target && target.classList && target.classList.contains('xterm-helper-textarea')),
        routeGitPaneShortcut: () => false,
        routeFilesShortcut: () => false,
        runNewShellCommand: async () => { calls.push('new-shell'); },
        canvasThreadIds: () => ['pane-1'],
        focusThread: async (id: string) => { calls.push(`focus:${id}`); },
        toggleSidebar: () => { calls.push('sidebar'); },
        state: { activeFileId: null, activeProjectId: 'project', activeThreadId: 'pane-1', projects: [{ id: 'project' }, { id: 'other' }] },
        removeProject: never('removeProject'),
        openAddProject: never('openAddProject'),
        createTerminalPane: never('createTerminalPane'),
        openPalette: never('openPalette'),
        commandInput: { focus: never('commandInput.focus') },
        switchTab: never('switchTab'),
        setActiveProject: never('setActiveProject'),
        toggleHelp: never('toggleHelp'),
      },
    );
    async function press(key: string, modifiers: Record<string, unknown>, code?: string) {
      let prevented = false;
      let stopped = false;
      const routed = routeGlobalShortcut({
        stopPropagation: () => { stopped = true; },
        key, code: code ?? `Key${key.toUpperCase()}`, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
        target: terminal,
        preventDefault: () => { prevented = true; },
        ...modifiers,
      });
      // The target receives the key before async focus or shell creation resolves.
      if (modifiers.ctrlKey) {
        const owned = /^[t1-9]$/.test(key);
        expect(stopped).toBe(owned);
        expect(prevented).toBe(owned);
      }
      await routed;
      return prevented;
    }

    for (const [key, code] of [['w'], ['b'], ['f'], ['o'], ['k'], ['['], [']']] as Array<[string, string?]>) {
      expect(await press(key, { ctrlKey: true }, code)).toBe(false);
    }
    // Shift and Option variants are the shell's too.
    expect(await press('W', { ctrlKey: true, shiftKey: true }, 'KeyW')).toBe(false);
    expect(await press('T', { ctrlKey: true, shiftKey: true }, 'KeyT')).toBe(false);
    expect(await press('∫', { ctrlKey: true, altKey: true }, 'KeyB')).toBe(false);
    expect(calls).toEqual([]);

    // Outside a terminal, ⌃W still never closes the project: in the composer
    // it is the same delete-word key.
    let composerPrevented = false;
    await routeGlobalShortcut({
      key: 'w', code: 'KeyW', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false,
      target: { tagName: 'TEXTAREA', classList: { contains: () => false } },
      preventDefault: () => { composerPrevented = true; },
    });
    expect(composerPrevented).toBe(false);
    expect(calls).toEqual([]);

    // The two Control shortcuts the app owns still work from a terminal.
    expect(await press('t', { ctrlKey: true }, 'KeyT')).toBe(true);
    expect(await press('1', { ctrlKey: true }, 'Digit1')).toBe(true);
    for (const digit of '23456789') {
      expect(await press(digit, { ctrlKey: true }, 'Digit' + digit)).toBe(true);
    }
    // A ⌘ combination there is still the app's.
    expect(await press('b', { metaKey: true }, 'KeyB')).toBe(true);
    expect(calls).toEqual(['new-shell', 'focus:pane-1', 'sidebar']);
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
        routeGitPaneShortcut: () => false,
        isTerminalInput: (target: { classList?: { contains: (name: string) => boolean } } | undefined) =>
          Boolean(target && target.classList && target.classList.contains('xterm-helper-textarea')),
        filesPaneHasCanvasFocus: () => true,
        routeFilesShortcut,
        createTerminalPane: () => { terminalCreates += 1; return Promise.resolve(); },
        openAddProject: () => undefined,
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

  it('routes Command-F to the composer in the global handler', async () => {
    const calls = {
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
        routeGitPaneShortcut: () => false,
        isTerminalInput: (target: { classList?: { contains: (name: string) => boolean } } | undefined) =>
          Boolean(target && target.classList && target.classList.contains('xterm-helper-textarea')),
        routeFilesShortcut: () => false,
        handleExplicitFileSave: async () => undefined,
        createTerminalPane: async () => { throw new Error('terminal shortcut should not run'); },
        openAddProject: () => { throw new Error('project shortcut should not run'); },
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
        key: 'f',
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
      calls.focus = 0;
      calls.palette = [];
      expect(await dispatch({ key: 'f', ...modifier })).toBe(1);
      expect(calls).toEqual({ focus: 1, palette: [['/', true]] });
    }
  });
});
