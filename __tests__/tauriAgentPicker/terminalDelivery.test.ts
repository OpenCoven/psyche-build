import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { compileFunction, functionSource } from './fixtures.js';

const { Terminal } = createRequire(import.meta.url)('../../native/desktop/psyche-build-tauri/web/xterm.js');

// Model document capture followed immediately by textarea delivery. Run the
// vendored terminal's actual handler and observe onData, including when the
// browser default has already been cancelled. No native shell is involved.
function fixture(slots: number) {
  const terminal = new Terminal();
  const target = { classList: { contains: (name: string) => name === 'xterm-helper-textarea' }, value: '' };
  Object.assign(terminal._core, {
    browser: { ...terminal._core.browser, isMac: true },
    textarea: target,
    updateCursorStyle() {},
    _compositionHelper: { keydown: () => true },
  });
  const data: string[] = [];
  const actions: string[] = [];
  terminal.onData((text: string) => data.push(text));
  const pending = new Promise<void>(() => {});
  const route = compileFunction<(event: object) => Promise<void>>(functionSource('routeGlobalShortcut'), {
    isTerminalInput: compileFunction(functionSource('isTerminalInput'), {}),
    routeGitPaneShortcut: () => false,
    routeFilesShortcut: () => false,
    canvasThreadIds: () => Array.from({ length: slots }, (_, n) => String(n + 1)),
    focusThread(id: string) { actions.push(id); return pending; },
    runNewShellCommand() { actions.push('t'); return pending; },
  });
  function press(key: string, extra: Record<string, unknown> = {}) {
    let stopped = false;
    let prevented = false;
    const event = {
      target, key, ctrlKey: true, keyCode: key.toUpperCase().charCodeAt(0),
      code: key === 't' ? 'KeyT' : 'Digit' + key,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      ...extra,
    };
    void route(event);
    const capture = { stopped, prevented };
    if (!stopped) terminal._core._keyDown(event);
    return capture;
  }
  return { press, actions, data, dispose: () => terminal.dispose() };
}

it.each([0, 9])('keeps reserved shortcuts out of xterm with %i panes before actions settle', slots => {
  const f = fixture(slots);
  try {
    for (const key of 't123456789') {
      const capture = f.press(key);
      expect(f.data).toEqual([]);
      expect(capture).toEqual({ stopped: true, prevented: true });
    }
    expect(f.actions).toEqual(slots ? [...'t123456789'] : ['t']);
    for (const key of 'wbfocdaeul') f.press(key, { code: 'Key' + key.toUpperCase() });
    f.press('[', { code: 'BracketLeft', keyCode: 219 });
    f.press(']', { code: 'BracketRight', keyCode: 221 });
    expect(f.data).toEqual([...'wbfocdaeul[]'].map(k => String.fromCharCode(k.charCodeAt(0) & 31)));
  } finally {
    f.dispose();
  }
});

it('does not create extra shells during repeat or hijack composition and modified digits', () => {
  const f = fixture(9);
  try {
    f.press('t');
    expect(f.press('t', { repeat: true })).toEqual({ stopped: true, prevented: true });
    expect(f.press('Process', { code: 'KeyT', isComposing: true, keyCode: 229 }).stopped).toBe(false);
    expect(f.press('3', { altKey: true }).stopped).toBe(false);
    expect(f.press('3', { shiftKey: true }).stopped).toBe(false);
    expect(f.actions).toEqual(['t']);
    expect(f.data).not.toContain('\x14');
  } finally {
    f.dispose();
  }
});
