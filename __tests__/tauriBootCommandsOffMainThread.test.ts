import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { readDesktopCommandSurface } from './support/desktopCompositionRoot.js';

const SRC = 'native/desktop/psyche-build-tauri/src-tauri/src';
const lib = readFileSync(`${SRC}/lib.rs`, 'utf8');
const nativeSessions = readFileSync(`${SRC}/native_sessions.rs`, 'utf8');
const mainJs = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`missing function ${name}`);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

// A synchronous Tauri command runs on the main thread, and the window can
// neither draw nor take input until it returns. These ran during startup and
// were measured holding it (#649): the skill scan for over 100 ms, a tmux
// capture for 1.6 s. Each must stay an async command whose work runs on a
// worker thread, and its blocking body must not be a command of its own.
describe('desktop startup commands stay off the main thread (#649)', () => {
  const COMMANDS = [
    { name: 'agent_skills', source: lib, body: 'agent_skills_blocking' },
    { name: 'native_session_list', source: nativeSessions, body: 'list_native_sessions' },
    { name: 'native_session_capture', source: nativeSessions, body: 'capture_native_session' },
  ];

  it.each(COMMANDS)('$name is an async command that hands its work to a worker', ({ name, source, body }) => {
    expect(readDesktopCommandSurface()).toMatch(new RegExp(`\\n\\s*${name},`));
    const command = new RegExp(
      `#\\[tauri::command\\]\\s*(pub\\(crate\\) )?async fn ${name}\\([\\s\\S]*?\\n\\}`,
    ).exec(source);
    expect(command, `${name} must be an async command`).not.toBeNull();
    expect(command![0]).toMatch(/spawn_blocking|tmux_off_main_thread/);
    expect(command![0]).toContain(body);
    expect(source).not.toMatch(new RegExp(`#\\[tauri::command\\]\\s*(pub\\(crate\\) )?fn ${name}\\(`));
    expect(source).not.toMatch(new RegExp(`#\\[tauri::command\\]\\s*(pub\\(crate\\) )?(async )?fn ${body}\\(`));
  });

  it('checks the caller before any tmux work starts', () => {
    for (const name of ['native_session_list', 'native_session_capture']) {
      const command = new RegExp(`async fn ${name}\\([\\s\\S]*?\\n\\}`).exec(nativeSessions)![0];
      expect(command.indexOf('ensure_trusted_caller(webview.label())?;'))
        .toBeLessThan(command.indexOf('tmux_off_main_thread('));
    }
    expect(nativeSessions).toMatch(
      /async fn tmux_off_main_thread[\s\S]*?tauri::async_runtime::spawn_blocking\(work\)\s*\.await/,
    );
  });
});

describe('agent skill suggestions', () => {
  it('keeps the newest scan when the scan for a project the user left answers last', async () => {
    const replies = [deferred<unknown[]>(), deferred<unknown[]>()];
    const invoke = vi.fn(() => replies[invoke.mock.calls.length - 1]!.promise);
    const state: { env: object; agentSkills?: unknown[] } = { env: {} };
    const roots = ['/left', '/opened'];
    const load = Function(
      'state', 'invoke', 'activeProject', 'activeWorkspaceRoot', 'writeToActive', 'openPalette',
      `"use strict"; var paletteVisible = false; var agentSkillsRequest = 0;
       ${functionSource(mainJs, 'loadAgentSkills')}; return loadAgentSkills;`,
    )(state, invoke, () => ({}), () => roots.shift(), vi.fn(), vi.fn()) as () => void;

    load();
    load();
    expect(invoke.mock.calls.map((call) => (call as unknown[])[1])).toMatchObject([
      { projectRoot: '/left' }, { projectRoot: '/opened' },
    ]);
    replies[1]!.resolve([{ name: 'opened-skill' }]);
    await replies[1]!.promise;
    replies[0]!.resolve([{ name: 'left-skill' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.agentSkills).toEqual([{ name: 'opened-skill' }]);
  });

  it('still answers a reload request that a newer scan overtook', async () => {
    const replies = [deferred<unknown[]>(), deferred<unknown[]>()];
    const invoke = vi.fn(() => replies[invoke.mock.calls.length - 1]!.promise);
    const writeToActive = vi.fn();
    const state: { env: object; agentSkills?: unknown[] } = { env: {} };
    const load = Function(
      'state', 'invoke', 'activeProject', 'activeWorkspaceRoot', 'writeToActive', 'openPalette',
      `"use strict"; var paletteVisible = false; var agentSkillsRequest = 0;
       ${functionSource(mainJs, 'loadAgentSkills')}; return loadAgentSkills;`,
    )(state, invoke, () => ({}), () => '/repo', writeToActive, vi.fn()) as (verbose?: boolean) => void;

    load(true);
    load();
    replies[1]!.resolve([{ name: 'a' }, { name: 'b' }]);
    replies[0]!.resolve([{ name: 'a' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.agentSkills).toEqual([{ name: 'a' }, { name: 'b' }]);
    expect(writeToActive).toHaveBeenCalledOnce();
    expect(writeToActive.mock.calls[0]![0]).toContain('discovered 1 entries in /repo.');
  });

  it('declares its request counter beside the other module state', () => {
    expect(mainJs).toMatch(/\n {2}var agentSkillsRequest = 0;\n/);
  });
});
