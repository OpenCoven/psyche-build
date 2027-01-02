import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const app = 'native/desktop/psyche-build-tauri';
const mainJs = readFileSync(`${app}/web/main.js`, 'utf8');
const native = readFileSync(`${app}/src-tauri/src/session_activity.rs`, 'utf8');
const sessions = await import(pathToFileURL(resolve(`${app}/web/sessions/session-entry.js`)).href);
const { AGENT_MARKS } = await import(pathToFileURL(resolve(`${app}/web/sessions/agent-marks.mjs`)).href);

function functionSource(name: string): string {
  const start = mainJs.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start === -1) throw new Error(`missing function ${name}`);
  let depth = 0;
  for (let index = mainJs.indexOf('{', start); index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}' && --depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

describe('agent marks', () => {
  it('covers every agent the native side can name', () => {
    const table = native.slice(native.indexOf('const AGENTS'), native.indexOf('];', native.indexOf('const AGENTS')));
    const ids = [...table.matchAll(/^    \("([a-z]+)", &\[/gm)].map((match) => match[1]);
    expect(ids).toEqual(expect.arrayContaining(['coven', 'codex', 'claude', 'agy', 'grok', 'opencode', 'hermes', 'openclaw']));
    expect(ids.sort()).toEqual(Object.keys(AGENT_MARKS).sort());
  });

  it('draws each one as a single plain shape', () => {
    const doc = { createElementNS: (namespace: string, tag: string) => ({
      namespace, tag, attributes: {} as Record<string, string>, children: [] as unknown[],
      setAttribute(name: string, value: string) { this.attributes[name] = value; },
      appendChild(child: unknown) { this.children.push(child); },
    }) };
    for (const [id, mark] of Object.entries<any>(AGENT_MARKS)) {
      expect(mark.path, id).toMatch(/^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/);
      expect(mark.label).toMatch(/^[A-Z]/);
      const svg = sessions.createAgentMark(doc, id);
      expect(svg.attributes).toMatchObject({ viewBox: '0 0 24 24', fill: mark.tint ?? 'currentColor', 'aria-hidden': 'true' });
      expect(svg.children).toMatchObject([{ tag: 'path', attributes: { d: mark.path } }]);
    }
    for (const id of ['vim', '', null, 'constructor', '__proto__']) expect(sessions.createAgentMark(doc, id)).toBeNull();
  });
});

describe('a session running an agent', () => {
  const project = { id: 'p', name: 'repo', root: '/repo', worktrees: [{ path: '/repo', branch: 'main', is_main: true }] };
  const thread = { id: 't', name: 'session 1', projectId: 'p', kind: 'shell', worktreePath: '/repo', status: 'running', launch: { command: '/bin/zsh', args: [] } };
  const row = (extra: object) => sessions.buildSidebarProjectModel({ project, localSessions: [{ ...thread, ...extra }] }).rows[0];

  it('carries the agent in its row, and its shell again afterwards', () => {
    expect(row({ agent: 'claude' })).toMatchObject({ agent: { id: 'claude', label: 'Claude' }, meta: 'Claude' });
    expect(row({ agent: null })).toMatchObject({ agent: null, meta: 'zsh' });
    expect(row({ agent: 'made-up' })).toMatchObject({ agent: null, meta: 'zsh' });
  });

  it('stays the same row, in the same place, and is found by the agent name', () => {
    expect(row({ agent: 'codex' }).selectionKey).toBe(row({}).selectionKey);
    expect(row({ agent: 'codex' }).type).toBe('shells');
    const found = (query: string) => sessions.buildSidebarProjectModel({ project, localSessions: [{ ...thread, agent: 'codex' }], query }).rows.length;
    expect([found('codex'), found('claude')]).toEqual([1, 0]);
  });

  it('shows a Coven session by the agent it runs', () => {
    const coven = (harness: string) => sessions.buildSidebarProjectModel({
      project, covenSessions: [{ id: 's', title: 'task', harness, status: 'running', cwd: '/repo', projectRoot: '/repo', labels: ['source:psyche-build'] }],
    }).rows[0]?.agent?.id;
    expect([coven('claude'), coven('something-new')]).toEqual(['claude', 'coven']);
  });
});

describe('looking up what sessions run', () => {
  function page(threads: Array<Record<string, unknown>>) {
    const document = { hidden: false };
    const answers: unknown[] = [];
    let during = () => {};
    const invoke = vi.fn(async () => {
      const answer = answers.shift() ?? [];
      during();
      return answer;
    });
    const syncThreadPaneMetadata = vi.fn();
    const renderSessionList = vi.fn();
    const scheduleShellSuggestion = vi.fn();
    const nameSessionOnDevice = vi.fn(() => false);
    const api = Function(
      'state', 'document', 'invoke', 'findThread', 'syncThreadPaneMetadata', 'renderSessionList', 'PsycheSessions', 'scheduleShellSuggestion', 'nameSessionOnDevice',
      `"use strict"; var SESSION_ACTIVITY_DELAY_MS = 500, SESSION_ACTIVITY_SOON_MS = 250, SESSION_ACTIVITY_INTERVAL_MS = 2500, sessionActivityTimer = 0, sessionActivityAt = 0, sessionActivityBusy = false, sessionActivityNext = null;
      ${functionSource('scheduleSessionActivity')}
      ${functionSource('hideShellSuggestion')}
      ${functionSource('refreshSessionActivity')}
      return { scheduleSessionActivity, refreshSessionActivity };`,
    )({ threads }, document, invoke, (id: string) => threads.find((thread) => thread.id === id) ?? null, syncThreadPaneMetadata, renderSessionList, sessions, scheduleShellSuggestion, nameSessionOnDevice);
    const whileAsking = (callback: () => void) => { during = callback; };
    return { ...api, document, answers, invoke, nameSessionOnDevice, syncThreadPaneMetadata, renderSessionList, scheduleShellSuggestion, whileAsking };
  }

  it('updates only the sessions that changed', async () => {
    const threads = [{ id: 'a' }, { id: 'b', agent: 'codex' }, { id: 'c', agent: 'claude' }] as Array<Record<string, unknown>>;
    const { refreshSessionActivity, answers, syncThreadPaneMetadata, renderSessionList } = page(threads);
    answers.push([{ id: 'a', agent: 'claude' }, { id: 'b', agent: null }, { id: 'c', agent: 'claude' }, { id: 'closed', agent: 'grok' }, null]);
    await expect(refreshSessionActivity()).resolves.toBe(true);
    expect(threads.map(({ agent }) => agent)).toEqual(['claude', null, 'claude']);
    expect(syncThreadPaneMetadata).toHaveBeenCalledTimes(2);
    answers.push([{ id: 'a', agent: 'claude' }, { id: 'b', agent: 'not-an-agent' }]);
    await expect(refreshSessionActivity()).resolves.toBe(false);
    expect(renderSessionList).toHaveBeenCalledTimes(1);
  });

  it('looks soon after a session prints, then at most every few seconds, and not in a hidden window', async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { scheduleSessionActivity, document, invoke } = page([]);
      for (let index = 0; index < 50; index += 1) scheduleSessionActivity();
      await vi.advanceTimersByTimeAsync(499);
      expect(invoke).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke.mock.calls).toEqual([['native_session_activity']]);
      scheduleSessionActivity();
      await vi.advanceTimersByTimeAsync(2400);
      expect(invoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(invoke).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invoke).toHaveBeenCalledTimes(2);
      document.hidden = true;
      scheduleSessionActivity();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    expect(mainJs).toContain('document.addEventListener("visibilitychange", function () { scheduleSessionActivity(); });');
  });

  it('looks again a moment after Enter, without waiting out the interval', async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { scheduleSessionActivity, invoke } = page([]);
      scheduleSessionActivity();
      await vi.advanceTimersByTimeAsync(500);
      scheduleSessionActivity();
      scheduleSessionActivity(true);
      await vi.advanceTimersByTimeAsync(249);
      expect(invoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a return to the shell even when the same CLI starts again', async () => {
    const thread = { id: 'a', agent: 'copilot', foregroundRevision: 0 };
    const h = page([thread]);
    const cli = { id: 'a', agent: 'copilot', atPrompt: false };
    h.answers.push([cli], [{ id: 'a', agent: null, atPrompt: true }], [cli], [cli]);
    for (const revision of [0, 1, 2, 2]) {
      await h.refreshSessionActivity();
      expect(thread.foregroundRevision).toBe(revision);
    }
  });

  it('invalidates CLI delivery across same-label process changes and missing observations', async () => {
    const thread = { id: 'a', foregroundRevision: 0 };
    const h = page([thread]);
    const first = { id: 'a', agent: 'copilot', foregroundToken: 'opaque-a' };
    const next = { ...first, foregroundToken: 'opaque-b' };
    h.answers.push([first], [first], [next], [], [next]);
    for (const revision of [1, 1, 2, 3, 4]) {
      await h.refreshSessionActivity();
      expect(thread.foregroundRevision).toBe(revision);
    }
  });

  it('asks one question at a time, however long the answer takes', async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { scheduleSessionActivity, invoke } = page([]);
      let answer = (_sessions: unknown[]) => {};
      let fail = (_error: Error) => {};
      const slowly = () => new Promise<unknown[]>((resolve, reject) => { answer = resolve; fail = reject; });
      invoke.mockImplementationOnce(slowly).mockImplementationOnce(slowly);
      scheduleSessionActivity();
      await vi.advanceTimersByTimeAsync(500);
      for (let index = 0; index < 20; index += 1) {
        scheduleSessionActivity(index === 3);
        await vi.advanceTimersByTimeAsync(3_000);
      }
      expect(invoke).toHaveBeenCalledTimes(1);
      // What was asked for meanwhile is looked up once, as soon as Enter asks for it.
      answer([]);
      await vi.advanceTimersByTimeAsync(249);
      expect(invoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(2);
      // A failure lets the next one through too.
      scheduleSessionActivity();
      fail(new Error('tmux took too long'));
      await vi.advanceTimersByTimeAsync(2_500);
      expect(invoke).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('notes which shells wait at their prompt, and where', async () => {
    const threads = [{ id: 'a' }, { id: 'b' }] as Array<Record<string, unknown>>;
    const { refreshSessionActivity, answers, scheduleShellSuggestion } = page(threads);
    answers.push([{ id: 'a', agent: null, atPrompt: true, cwd: '/repo/src' }, { id: 'b', agent: 'claude', atPrompt: 'yes', cwd: 7 }]);
    await refreshSessionActivity();
    expect(threads.map(({ atPrompt, promptCwd }) => [atPrompt, promptCwd])).toEqual([[true, '/repo/src'], [false, '']]);
    expect(scheduleShellSuggestion.mock.calls).toEqual([[threads[0]]]);
  });

  it.each([false, true])('retires a missing prompt without inferring exit (partial response: %s)', async partial => {
    const missing: Record<string, unknown> = { id: 'a', status: 'running', ptyGeneration: 1, ptyLifecycleToken: 2 };
    const other: Record<string, unknown> = { id: 'b' };
    const h = page([missing, other]);
    const sample = { id: 'a', agent: 'codex', atPrompt: true, cwd: '/repo' };
    const neighbor = { id: 'b', atPrompt: true, cwd: '/repo/src' };
    h.answers.push([sample, neighbor], partial ? [neighbor] : [], [sample]);
    await h.refreshSessionActivity();
    const original = missing.shellPrompt;
    const adjacent = other.shellPrompt;
    missing.shellSuggestion = {
      awaiting: false, anchor: {}, request: 4, ghost: { hidden: false }, source: 'path', count: 1, remainder: 'file',
    };

    await expect(h.refreshSessionActivity()).resolves.toBe(false);
    expect(missing).toMatchObject({
      status: 'running', agent: 'codex', shellPrompt: null, atPrompt: false, promptCwd: '',
      shellSuggestion: { awaiting: true, anchor: null, request: 5, ghost: { hidden: true }, count: 0, remainder: '' },
    });
    expect(other.shellPrompt).toBe(partial ? adjacent : null);
    expect(h.nameSessionOnDevice).toHaveBeenCalledTimes(partial ? 3 : 2);
    await h.refreshSessionActivity();
    expect(missing.shellPrompt).toBeTruthy();
    expect(missing.shellPrompt).not.toBe(original);
  });

  it('does not retire prompts established after the request began', async () => {
    const threads = ['turn', 'generation', 'lifecycle', 'client'].map(id => ({
      id, promptTurn: 1, ptyGeneration: 1, ptyLifecycleToken: 1, atPrompt: true,
    }));
    const h = page(threads);
    h.whileAsking(() => {
      threads[0].promptTurn++;
      threads[1].ptyGeneration++;
      threads[2].ptyLifecycleToken++;
      threads[3] = { ...threads[3] };
    });
    h.answers.push([]);
    await h.refreshSessionActivity();
    expect(threads.every(thread => thread.atPrompt)).toBe(true);
  });

  it('lets no answer from before Enter put the prompt back', async () => {
    const threads = [{ id: 'a', promptTurn: 3, atPrompt: false }, { id: 'b' }] as Array<Record<string, unknown>>;
    const { refreshSessionActivity, answers, scheduleShellSuggestion, whileAsking } = page(threads);
    answers.push([{ id: 'a', agent: null, atPrompt: true, cwd: '/repo' }, { id: 'b', agent: null, atPrompt: true, cwd: '/repo' }]);
    // Enter in session a while the native side is still answering.
    whileAsking(() => { threads[0].promptTurn = 4; });
    await refreshSessionActivity();
    expect(threads.map(({ atPrompt }) => atPrompt)).toEqual([false, true]);
    expect(scheduleShellSuggestion.mock.calls).toEqual([[threads[1]]]);
    whileAsking(() => {});
    answers.push([{ id: 'a', agent: null, atPrompt: true, cwd: '/repo' }]);
    await refreshSessionActivity();
    expect(threads[0].atPrompt).toBe(true);
  });

  it.each([false, true])('keeps the newest shell sample when an agent reply arrives late (Enter: %s)', async enter => {
    const thread = { id: 'a', promptTurn: 1, agent: 'agy' };
    const h = page([thread]);
    let release!: () => void;
    h.answers.push(new Promise(resolve => {
      release = () => resolve([{ id: 'a', agent: 'agy', cwd: '/old', title: 'Old title' }]);
    }));
    const pending = h.refreshSessionActivity();
    if (enter) thread.promptTurn++;
    h.answers.push([{ id: 'a', agent: null, cwd: '/fresh', atPrompt: true }]);
    await expect(h.refreshSessionActivity()).resolves.toBe(true);
    release();
    await expect(pending).resolves.toBe(false);
    expect(thread).toMatchObject({ agent: null, promptCwd: '/fresh', atPrompt: true });
    expect(h.nameSessionOnDevice).toHaveBeenCalledTimes(1);
    expect(h.syncThreadPaneMetadata).toHaveBeenCalledTimes(1);
    expect(h.renderSessionList).toHaveBeenCalledTimes(1);
    expect(h.scheduleShellSuggestion).toHaveBeenCalledTimes(1);
  });

  it('keeps updating when polls overlap but answer in order', async () => {
    const thread = { id: 'a', agent: null };
    const h = page([thread]);
    let release!: () => void;
    h.answers.push([{ id: 'a', agent: 'codex' }], new Promise(resolve => {
      release = () => resolve([{ id: 'a', agent: null }]);
    }));
    const first = h.refreshSessionActivity();
    const second = h.refreshSessionActivity();
    await expect(first).resolves.toBe(true);
    expect(thread.agent).toBe('codex');
    release();
    await expect(second).resolves.toBe(true);
    expect(thread.agent).toBeNull();
  });

  it.each(['thread', 'promptTurn', 'ptyGeneration', 'ptyLifecycleToken'] as const)(
    'discards every field of a sample after a change of %s',
    async change => {
      const threads = [{ id: 'a', promptTurn: 0, ptyGeneration: 1, ptyLifecycleToken: 1 }];
      const h = page(threads);
      h.answers.push([{ id: 'a', agent: 'agy', title: 'Old title', cwd: '/old', atPrompt: true }]);
      h.whileAsking(() => {
        if (change === 'thread') threads[0] = { ...threads[0] };
        else threads[0][change]++;
      });
      await expect(h.refreshSessionActivity()).resolves.toBe(false);
      expect(threads[0]).not.toHaveProperty('promptCwd');
      expect(threads[0]).not.toHaveProperty('atPrompt');
      expect(h.nameSessionOnDevice).not.toHaveBeenCalled();
      expect(h.syncThreadPaneMetadata).not.toHaveBeenCalled();
      expect(h.renderSessionList).not.toHaveBeenCalled();
      expect(h.scheduleShellSuggestion).not.toHaveBeenCalled();
    },
  );

  it('keeps command lines on the native side', () => {
    const payload = native.slice(native.indexOf('pub(crate) struct NativeSessionActivity'), native.indexOf('#[derive(Debug, PartialEq, Eq)]'));
    expect([...payload.matchAll(/pub\(crate\) (\w+):/g)].map((match) => match[1])).toEqual(['id', 'agent', 'foreground_token', 'at_prompt', 'cwd', 'title']);
    expect(native).toContain('before.initial_title.as_ref() != Some(title) && !is_agent_command(title)');
    expect(payload).toContain("agent: Option<&'static str>");
    expect(native).toContain('ensure_trusted_caller(webview.label())?;');
    expect(native).toContain('tmux_off_main_thread(read_session_activity).await');
  });
});
