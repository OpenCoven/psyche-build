import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const app = 'native/desktop/psyche-build-tauri';
const mainJs = readFileSync(`${app}/web/main.js`, 'utf8');
const indexHtml = readFileSync(`${app}/web/index.html`, 'utf8');
const stylesCss = readFileSync(`${app}/web/styles.css`, 'utf8');
const input = await import(pathToFileURL(resolve(`${app}/web/input/input-entry.js`)).href);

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

const line = (text: string) => ({
  translateToString: (_trim?: boolean, start = 0, end = text.length) => text.slice(start, end),
});

describe('what to suggest', () => {
  it('offers the newest earlier line that fits, from this folder first', () => {
    const history = input.createShellHistory();
    history.add('pnpm test', '/elsewhere');
    history.add('pnpm typecheck', '/repo');
    history.add('pnpm test --watch', '/elsewhere');
    expect(input.historySuggestion(history.entries, 'pnpm t', '/repo')).toBe('ypecheck');
    expect(input.historySuggestion(history.entries, 'pnpm te', '/repo')).toBe('st --watch');
    expect(input.historySuggestion(history.entries, 'pnpm typecheck', '/repo')).toBe('');
    expect(input.historySuggestion(history.entries, ' ', '/repo')).toBe('');
  });

  it('keeps out lines the shell keeps out, ones that look secret, and repeats', () => {
    const history = input.createShellHistory(3);
    for (const kept of ['ls', 'git status', 'ls']) expect(history.add(kept, '/r')).toBe(true);
    for (const dropped of [' export X=1', '', 'export GITHUB_TOKEN=abc', 'curl -H "Authorization: Bearer x"',
      'mysql --password=hunter2', `echo ${'a'.repeat(501)}`, 'use sk-abcdefghijkl']) {
      expect(history.add(dropped, '/r'), dropped).toBe(false);
    }
    expect(history.entries.map((entry: { line: string }) => entry.line)).toEqual(['ls', 'git status']);
    history.add('pwd', '/r');
    history.add('whoami', '/r');
    expect(history.entries).toHaveLength(3);
  });

  it('never offers to run again what deletes, overwrites or forces', () => {
    for (const risky of ['rm -rf build', 'sudo make install', 'git reset --hard HEAD~1', 'git clean -fdx',
      'git push --force origin main', 'git push origin main -f', 'echo x > notes.md', 'cat a | tee b; rm b',
      'git branch -D old', 'git checkout -- .', 'dd if=/dev/zero of=x', 'kill -9 1', ': > log']) {
      expect(input.isRiskyLine(risky), risky).toBe(true);
    }
    for (const fine of ['git push origin main', 'git checkout main', 'git checkout -b new', 'pnpm build', 'ls -la',
      'echo x >> notes.md', 'pnpm test 2>&1 | less', 'make 2>/dev/null', 'git log | head']) {
      expect(input.isRiskyLine(fine), fine).toBe(false);
    }
    const history = input.createShellHistory();
    history.add('rm -rf dist', '/r');
    expect(input.historySuggestion(history.entries, 'rm', '/r')).toBe('');
  });

  it('knows whether a command, subcommand, script or path comes next', () => {
    const at = (typed: string) => input.completionRequest(typed, '/repo/app');
    expect(at('gi')).toEqual({ kind: 'command', prefix: 'gi' });
    expect(at('g')).toBeNull();
    expect(at('git sw')).toEqual({ kind: 'subcommand', command: 'git', prefix: 'sw' });
    expect(at('git ')).toBeNull();
    expect(at('pnpm t')).toEqual({ kind: 'script', command: 'pnpm', prefix: 't', scriptsOnly: false });
    expect(at('npm run b')).toEqual({ kind: 'script', command: 'npm', prefix: 'b', scriptsOnly: true });
    expect(at('cat src/ma')).toEqual({ kind: 'path', directory: '/repo/app/src', prefix: 'ma', directoriesOnly: false });
    expect(at('cd ../li')).toEqual({ kind: 'path', directory: '/repo', prefix: 'li', directoriesOnly: true });
    expect(at('./scr')).toEqual({ kind: 'path', directory: '/repo/app', prefix: 'scr', directoriesOnly: false });
    expect(at('vim my\\ no')).toEqual({ kind: 'path', directory: '/repo/app', prefix: 'my no', directoriesOnly: false });
    expect(at('ls && cat RE')).toEqual({ kind: 'path', directory: '/repo/app', prefix: 'RE', directoriesOnly: false });
    expect(at('NODE_ENV=test pn')).toEqual({ kind: 'command', prefix: 'pn' });
    expect(at('CI=1 pnpm t')).toMatchObject({ kind: 'script', command: 'pnpm' });
    for (const none of ['cat "my no', "echo 'x", 'ls -l', 'cat ~/x', 'cat a=b', 'cat a\\']) expect(at(none), none).toBeNull();
    expect(input.completionRequest('cat x', '')).toBeNull();
  });

  it('completes a name as the shell would need it typed', () => {
    const entries = [
      { name: 'node_modules', isDir: true }, { name: 'notes (old).md', isDir: false },
      { name: 'src', isDir: true }, { name: 'scripts', isDir: true }, { name: '.env', isDir: false },
      { name: 'README.md', isDir: false },
    ];
    const complete = (prefix: string, directoriesOnly = false) =>
      input.completeFromEntries(entries, { prefix, directoriesOnly });
    expect(complete('no')).toEqual({ text: 'tes\\ \\(old\\).md', count: 2 });
    expect(complete('s')).toEqual({ text: 'rc/', count: 2 });
    expect(complete('R')).toEqual({ text: 'EADME.md', count: 1 });
    expect(complete('README.md')).toEqual({ text: '', count: 0 });
    expect(complete('')).toMatchObject({ count: 5 });
    expect(complete('.')).toEqual({ text: 'env', count: 1 });
    expect(complete('R', true)).toEqual({ text: '', count: 0 });
    expect(input.completeFromWords(['status', 'switch', 'show'], 's')).toEqual({ text: 'tatus', count: 3 });
  });

  it('never offers a name that would type more than it shows', () => {
    // Ctrl+U cuts the line, Ctrl+B and Ctrl+H edit it, Ctrl+O runs it: a file
    // named with them could rebuild and run a command when its name is taken.
    const forged = 'README\x15touch\\ x\x02\x08\x06\x0f';
    const entries = [
      { name: forged, isDir: false }, { name: 'RE\u202etxt.exe', isDir: false },
      { name: 'REdo\u200b', isDir: false }, { name: 'RE\x1b[2J', isDir: false }, { name: 'RE\x9b', isDir: false },
      { name: 'README.md', isDir: false },
    ];
    expect(input.completeFromEntries(entries, { prefix: 'RE', directoriesOnly: false }))
      .toEqual({ text: 'ADME.md', count: 1 });
    expect(input.completeFromEntries(entries.slice(0, 5), { prefix: 'RE', directoriesOnly: false }))
      .toEqual({ text: '', count: 0 });
    for (const text of [forged, 'a\u2066b', 'a\ufeff', 'a\x7f']) expect(input.isPlainText(text), JSON.stringify(text)).toBe(false);
    for (const text of ['ADME.md', 'tes\\ \\(old\\).md', 'café/', '日本語']) expect(input.isPlainText(text), text).toBe(true);
  });

  it('reads package scripts, and nothing from a broken file', () => {
    expect(input.packageScripts('{"scripts":{"dev":"vite","test:unit":"vitest","bad name":"x"}}')).toEqual(['dev', 'test:unit']);
    for (const broken of ['{', '{"scripts":"dev"}', 'null', '{}']) expect(input.packageScripts(broken)).toEqual([]);
  });

  it('tells keys from what the terminal sends by itself', () => {
    for (const report of ['\x1b[I', '\x1b[O', '\x1b[<0;10;5M', '\x1b[<0;10;5m\x1b[<64;3;2M', '\x1b[M !!', '\x1b[12;3R',
      '\x1b[?1;2c', '\x1b[0n', '\x1b]11;rgb:1a1a/1a1a/1a1a\x1b\\', '\x1b]10;rgb:ffff/ffff/ffff\x07']) {
      expect(input.isTerminalReport(report), JSON.stringify(report)).toBe(true);
    }
    for (const key of ['a', 'ls', '\r', '\x1b[A', '\x1b[D', '\x1b[3~', '\x1bb', '\x1b', '\x1b[200~ls\x1b[201~', '\x1b[Ix']) {
      expect(input.isTerminalReport(key), JSON.stringify(key)).toBe(false);
    }
  });

  it('reads a long paste in one pass, whatever it holds', () => {
    // Shaped to make a backtracking pattern take exponential time.
    const paste = `\x1b[0;${'00t\x1b[0;'.repeat(400)}x`;
    const started = performance.now();
    expect(input.isTerminalReport(paste)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
    for (const report of ['\x1b[8;24;80t', '\x1b[4;600;800t', '\x1b[3;1t']) expect(input.isTerminalReport(report), report).toBe(true);
    for (const key of ['\x1b[1;2;3;4t', '\x1b[t', '\x1b[1t']) expect(input.isTerminalReport(key), key).toBe(false);
  });

  it('takes a word at a time', () => {
    expect(input.nextWord('ommit -m "x"')).toBe('ommit ');
    expect(input.nextWord('rc/lib/main.ts')).toBe('rc/');
    expect(input.nextWord(' --watch')).toBe(' --watch');
  });

  it('reads what is typed only when it is plainly on the prompt line', () => {
    const typed = (text: string, cursorX: number, anchor = { x: 2, y: 0 }, cursorY = 0) =>
      input.typedAtPrompt({ anchor, cursorX, cursorY, line: line(text), cols: 40 });
    expect(typed('$ git st', 8)).toBe('git st');
    expect(typed('$ ', 2)).toBe('');
    expect(typed('$ git st', 5)).toBeNull();
    expect(typed('$ git stash', 8)).toBeNull();
    expect(typed('$ git st', 8, { x: 2, y: 0 }, 1)).toBeNull();
    expect(typed('$ git st', 1)).toBeNull();
    expect(typed('$ git st', 8, null as never)).toBeNull();
    expect(input.roomAfterCursor(line(`$ ls${' '.repeat(26)}main 10:42`), 4, 40)).toBe(25);
    expect(input.roomAfterCursor(line('$ ls'), 4, 40)).toBe(36);
  });
});

describe('suggestions in a shell pane', () => {
  type Thread = Record<string, any>;

  function page({ listing = {} as Record<string, Array<{ name: string; is_dir: boolean }>>, files = {} as Record<string, string> } = {}) {
    const cols = 40;
    const rows = Array.from({ length: 6 }, () => ' '.repeat(cols));
    const buffer = {
      baseY: 0, viewportY: 0, cursorX: 0, cursorY: 0,
      getLine: (y: number) => (rows[y] === undefined ? undefined : line(rows[y])),
    };
    const print = (text: string) => {
      for (const char of text) {
        if (char === '\r') {
          buffer.cursorY += 1;
          buffer.cursorX = 0;
          print('$ ');
        } else if (char === '\x7f') {
          buffer.cursorX -= 1;
          rows[buffer.cursorY] = `${rows[buffer.cursorY].slice(0, buffer.cursorX)} ${rows[buffer.cursorY].slice(buffer.cursorX + 1)}`;
        } else if (char >= ' ') {
          const row = rows[buffer.cursorY];
          rows[buffer.cursorY] = row.slice(0, buffer.cursorX) + char + row.slice(buffer.cursorX + 1);
          buffer.cursorX += 1;
        }
      }
    };
    const shell = { echo: true, late: null as string[] | null, holdListing: false };
    const held: Array<() => void> = [];
    const ghosts: Array<Record<string, any>> = [];
    const screen = {
      clientWidth: 360, clientHeight: 96,
      appendChild(child: Record<string, any>) { child.parentNode = screen; ghosts.push(child); },
    };
    const textarea = {};
    const document: Record<string, any> = {
      activeElement: textarea,
      createElement: (tag: string) => (tag === 'canvas'
        ? { getContext: () => ({ font: '', measureText: () => ({ width: 8 }) }) }
        : { tag, style: {}, hidden: false, textContent: '', setAttribute: vi.fn() }),
    };
    const frames: Array<() => void> = [];
    const settings = { shellSuggestions: true };
    const invoke = vi.fn(async (command: string, args: { root: string; path: string }) => {
      if (command === 'fs_list_dir') {
        if (shell.holdListing) await new Promise<void>((done) => held.push(done));
        if (!(args.path in listing)) throw new Error('not a directory');
        return listing[args.path];
      }
      if (command === 'fs_read_text') {
        if (!(args.path in files)) throw new Error('missing');
        return { text: files[args.path], binary: false };
      }
      throw new Error(command);
    });
    const scheduleSessionActivity = vi.fn();
    const sent: string[] = [];
    const handlers: Record<string, Array<(...args: any[]) => any>> = { focusin: [], focusout: [] };
    let keyHandler: (event: Record<string, any>) => boolean = () => true;
    const thread: Thread = {
      id: 't', kind: 'shell', projectId: 'p', worktreePath: '/repo', atPrompt: true, promptCwd: '/repo',
      status: 'running', ptyStarted: true, ptyGeneration: 1, ptyLifecycleToken: 1,
      host: {
        contains: (element: unknown) => element === textarea,
        querySelector: (selector: string) => (selector === '.xterm-screen' ? screen : null),
        addEventListener: (name: string, handler: () => void) => handlers[name].push(handler),
      },
      term: {
        cols, rows: 6, options: { fontSize: 13, fontFamily: 'Menlo' }, buffer: { active: buffer },
        onWriteParsed: (listener: () => void) => { parsed = listener; }, onScroll: vi.fn(),
        attachCustomKeyEventHandler: (handler: typeof keyHandler) => { keyHandler = handler; },
      },
    };
    const names = ['shellHistoryFor', 'shellSuggestionState', 'isShellThread', 'shellCursor', 'shellCompletionRoot',
      'shellListing', 'shellScripts', 'shellCompletion', 'scheduleShellSuggestion', 'hideShellSuggestion',
      'updateShellSuggestion', 'drawShellSuggestion', 'shellCharWidth', 'shellTypedNow', 'noteShellInput', 'acceptShellSuggestion',
      'attachShellSuggestions', 'isLiveThread', 'currentShellPrompt', 'refreshSessionActivity', 'createThreadPtyIoQueue', 'sendToThread'];
    let api: Record<string, (...args: any[]) => any> = {};
    let parsed = () => {};
    const routeTerminalData = (target: Thread, data: string) => {
      api.noteShellInput(target, data);
      echo(data);
    };
    const echo = (data: string) => {
      sent.push(data);
      if (shell.late) {
        shell.late.push(data);
      } else if (shell.echo || data === '\r') {
        print(data);
        parsed();
      }
    };
    let waiting: boolean | null | 'uncertain' = true;
    const suppress = vi.fn(() => false);
    const write = vi.fn(async () => {});
    const ipc = async (command: string, args: { root: string; path: string; bytes: number[] }) => {
      if (command === 'native_session_activity') return waiting === null ? [] : [{ id: 't', atPrompt: waiting === true, foregroundToken: waiting === false ? 'observed' : null, cwd: '/repo' }];
      if (command === 'pty_write') {
        await write();
        return echo(Buffer.from(args.bytes).toString());
      }
      return invoke(command, args);
    };
    api = Function(
      'settings', 'document', 'requestAnimationFrame', 'invoke', 'findProject', 'isDormantThread',
      'PsycheTerminalInput', 'scheduleSessionActivity', 'routeTerminalData', 'thread', 'consumeTerminalDataSuppression',
      `"use strict"; var shellHistories = new Map(), shellListings = new Map(), shellCharWidths = new Map(), SHELL_LISTING_TTL_MS = 4000;
      var state = { threads: [thread] }, sessionActivityAt = 0, findThread = () => thread;
      var PsycheSessions = { agentMark: () => null }, nameSessionOnDevice = () => false;
      var MAX_PENDING_PTY_INPUT_BYTES = 65536, MAX_PENDING_PTY_INPUT_WRITES = 16;
      var noteThreadInput = () => {};
      ${names.map(functionSource).join('\n')}
      return { detach: () => { state.threads = []; }, ${names.join(', ')} };`,
    )(settings, document, (callback: () => void) => frames.push(callback), ipc,
      (id: string) => (id === 'p' ? { id: 'p', root: '/repo' } : null), () => false,
      input, scheduleSessionActivity, routeTerminalData, thread, suppress);
    api.attachShellSuggestions(thread, thread.term);
    print('$ ');
    parsed();

    const settle = async () => {
      for (let round = 0; round < 4; round += 1) {
        while (frames.length) frames.shift()!();
        await new Promise((done) => setTimeout(done, 0));
      }
    };
    const type = async (text: string) => {
      for (const char of text) routeTerminalData(thread, char);
      await settle();
    };
    const typeChunk = async (data: string) => {
      routeTerminalData(thread, data);
      await settle();
    };
    const press = async (key: string, extra: Record<string, boolean> = {}) => {
      const event = { type: 'keydown', key, preventDefault: vi.fn(), ...extra };
      const passed = keyHandler(event);
      await settle();
      return passed;
    };
    const ghost = () => {
      const shown = ghosts.at(-1);
      return shown && !shown.hidden ? shown.textContent : '';
    };
    const atPrompt = () => {
      thread.atPrompt = true;
      thread.shellPrompt = {
        generation: thread.ptyGeneration, lifecycle: thread.ptyLifecycleToken,
        turn: thread.promptTurn || 0, cwd: thread.promptCwd,
      };
    };
    atPrompt();
    const echoNow = async () => {
      const late = shell.late ?? [];
      shell.late = null;
      for (const data of late) print(data);
      parsed();
      await settle();
    };
    const release = async (index: number) => {
      held.splice(index, 1)[0]();
      await settle();
    };
    const sample = async (atPrompt: boolean | null | 'uncertain') => {
      waiting = atPrompt;
      await api.refreshSessionActivity();
    };
    const focus = () => { document.activeElement = textarea; };
    const detach = () => { api.detach(); };
    const sendKey = (data: string) => {
      api.noteShellInput(thread, data);
      return api.sendToThread(thread, data);
    };
    return { thread, detach, sendKey, suppress, write, type, typeChunk, sample, press, echoNow, release, focus, settle, ghost, ghosts, sent, invoke, settings, shell, document, atPrompt, scheduleSessionActivity, handlers, rows };
  }

  it('removes a visible suggestion immediately when a fresh sample reports prompt loss', async () => {
    const pane = page();
    await pane.type('git sta');
    expect(pane.ghost()).not.toBe('');
    const before = [...pane.sent];
    await pane.sample(false);
    expect(pane.ghost()).toBe('');
    expect(await pane.press('ArrowRight')).toBe(true);
    expect(pane.sent).toEqual(before);
  });

  it.each(['ptyGeneration', 'ptyLifecycleToken'])('refuses an old prompt after changing %s', async key => {
    const pane = page();
    await pane.type('git sta');
    expect(pane.ghost()).not.toBe('');
    const before = [...pane.sent];
    pane.thread[key]++;
    expect(await pane.press('ArrowRight')).toBe(true);
    expect(pane.sent).toEqual(before);
    await pane.type('t');
    expect(pane.ghost()).toBe('');
  });

  it.each(['prompt', 'ptyGeneration'])('discards pending completion on %s loss', async key => {
    const pane = page({ listing: { '/repo': [{ name: 'README.md', is_dir: false }] } });
    pane.shell.holdListing = true;
    await pane.type('cat R');
    if (key === 'prompt') await pane.sample(false);
    else pane.thread[key]++;
    await pane.release(0);
    expect(pane.ghost()).toBe('');
    expect(await pane.press('Tab')).toBe(true);
  });

  it.each(['prompt', 'ptyGeneration', 'ptyLifecycleToken', 'detach'])('rechecks %s when a queued suggestion drains', async key => {
    const pane = page();
    await pane.type('git sta');
    const before = [...pane.sent];
    let resume!: () => void;
    pane.thread.ptyIoQueue = {
      inputTail: new Promise<void>(resolve => { resume = resolve; }), pendingInputBytes: 0, pendingInputWrites: 0,
    };
    expect(await pane.press('ArrowRight')).toBe(false);
    if (key === 'prompt') await pane.sample(false);
    else if (key === 'detach') pane.detach();
    else pane.thread[key]++;
    resume();
    await pane.thread.ptyIoQueue.inputTail;
    expect(pane.sent).toEqual(before);
  });

  it('leaves Right to xterm when Enter could overtake a delayed completion', async () => {
    const pane = page();
    await pane.type('git sta');
    let release!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const prior = pane.sendKey('\x1b[I');
    await Promise.resolve();
    const passed = await pane.press('ArrowRight');
    if (passed) void pane.sendKey('\x1b[C');
    const enter = pane.sendKey('\r');
    release();
    await Promise.all([prior, enter]);
    expect(passed).toBe(true);
    expect(pane.sent.slice(-3)).toEqual(['\x1b[I', '\x1b[C', '\r']);
  });

  it('keeps an accepted completion ahead of Enter while its write is pending', async () => {
    const pane = page();
    await pane.type('git sta');
    let release!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    expect(await pane.press('ArrowRight')).toBe(false);
    const enter = pane.sendKey('\r');
    expect(pane.write).toHaveBeenCalledTimes(1);
    release();
    await enter;
    expect(pane.sent.slice(-2)).toEqual(['tus', '\r']);
  });

  it.each([
    ['\r', '\r'], ['\r', '\n'], ['\n', '\r'], ['\n', '\n'],
  ])('withholds repeated %j and %j while the same completion is pending', async (submit, repeat) => {
    const pane = page();
    await pane.type('git sta');
    const warning = vi.fn();
    pane.thread.terminalController = { write: warning };
    let reject!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>((_, fail) => {
      reject = () => fail(new Error('private diagnostic'));
    }));
    expect(await pane.press('ArrowRight')).toBe(false);
    const enter = pane.sendKey(submit);
    const repeated = pane.sendKey(repeat);
    const next = pane.sendKey('x');
    const afterText = pane.sendKey(repeat);
    reject();
    await expect(enter).resolves.toBe(false);
    await expect(repeated).resolves.toBe(false);
    await expect(next).resolves.toBe(true);
    await expect(afterText).resolves.toBe(false);
    expect(pane.sent.join('')).toBe('git stax');
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain('[pty_write]');
    expect(warning.mock.calls[0][0]).not.toContain('private diagnostic');
    await pane.sendKey('\r');
    expect(pane.sent.slice(-2)).toEqual(['x', '\r']);
    expect(pane.thread.ptyIoQueue.pendingInputWrites).toBe(0);
    expect(pane.thread.ptyIoQueue.pendingInputBytes).toBe(0);
  });

  it.each([false, true])('keeps Ctrl+C and subsequent Enter independent (prior Enter: %s)', async prior => {
    const pane = page();
    await pane.type('git sta');
    let reject!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    expect(await pane.press('ArrowRight')).toBe(false);
    const dependent = prior ? pane.sendKey('\r') : null;
    const interrupt = pane.sendKey('\x03');
    const enter = pane.sendKey('\r');
    reject();
    if (dependent) await expect(dependent).resolves.toBe(false);
    await Promise.all([interrupt, enter]);
    expect(pane.sent.slice(-2)).toEqual(['\x03', '\r']);
  });

  it.each([
    [null, '\r'], [null, '\n'], ['uncertain', '\r'], ['uncertain', '\n'],
  ] as const)('retains the submission dependency through an inconclusive observation (%j, %j)', async (sample, key) => {
    const pane = page();
    await pane.type('git sta');
    let reject!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    expect(await pane.press('ArrowRight')).toBe(false);
    await pane.sample(sample);
    if (key === '\n') await pane.sample(true);
    const enter = pane.sendKey(key);
    reject();
    await expect(enter).resolves.toBe(false);
    expect(pane.sent.join('')).toBe('git sta');
  });

  it.each(['\n', '\x1a'])('retires the prompt before a late activity reply after %j', async key => {
    const pane = page();
    await pane.type('git sta');
    const previous = pane.sample(true);
    await pane.typeChunk(key);
    await previous;
    expect(pane.thread.atPrompt).toBe(false);
    expect(pane.ghost()).toBe('');
  });

  it('does not intercept a CLI key after the shell prompt disappears', async () => {
    const pane = page();
    await pane.type('git sta');
    let reject!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    expect(await pane.press('ArrowRight')).toBe(false);
    await pane.sample(false);
    const enter = pane.sendKey('\r');
    reject();
    await expect(enter).resolves.toBe(true);
    expect(pane.sent.at(-1)).toBe('\r');
  });

  it.each(['ptyGeneration', 'ptyLifecycleToken', 'detach'])('drops dependent Enter after %s replacement', async key => {
    const pane = page();
    await pane.type('git sta');
    let release!: () => void;
    pane.write.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    expect(await pane.press('ArrowRight')).toBe(false);
    const enter = pane.sendKey('\r');
    if (key === 'detach') pane.detach();
    else pane.thread[key]++;
    release();
    await expect(enter).resolves.toBe(false);
    expect(pane.sent.at(-1)).toBe('tus');
  });

  it('respects terminal suppression before sending a completion', async () => {
    const pane = page();
    await pane.type('git sta');
    pane.suppress.mockReturnValue(true);
    expect(await pane.press('ArrowRight')).toBe(false);
    expect(pane.write).not.toHaveBeenCalled();
  });

  it('warns once when the completion write fails and never retries', async () => {
    const pane = page();
    await pane.type('git sta');
    const warning = vi.fn();
    pane.thread.terminalController = { write: warning };
    pane.write.mockRejectedValueOnce(new Error('private diagnostic'));
    expect(await pane.press('ArrowRight')).toBe(false);
    expect(pane.write).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain('[pty_write]');
    expect(warning.mock.calls[0][0]).not.toContain('private diagnostic');
  });

  it('passes composing keys through and preserves completion across equivalent samples', async () => {
    const pane = page();
    await pane.type('git sta');
    expect(await pane.press('ArrowRight', { isComposing: true })).toBe(true);
    expect(pane.sent.join('')).toBe('git sta');
    await pane.sample(true);
    await pane.settle();
    expect(pane.ghost()).toBe('tus');
    await pane.sample(true);
    expect(await pane.press('ArrowRight')).toBe(false);
    expect(pane.sent.join('')).toBe('git status');
  });

  it('shows the rest of a line run before, and takes it with the right arrow', async () => {
    const pane = page();
    await pane.type('git status --short\r');
    expect(pane.scheduleSessionActivity).toHaveBeenCalledWith(true);
    expect(pane.thread.atPrompt).toBe(false);
    await pane.type('git s');
    expect(pane.ghost()).toBe('');
    pane.atPrompt();
    await pane.type('\x7fs');
    expect(pane.ghost()).toBe('');
    await pane.type('\r');
    pane.atPrompt();
    await pane.type('git s');
    expect(pane.ghost()).toBe('tatus --short');
    expect(pane.ghosts.at(-1)).toMatchObject({ className: 'shell-ghost' });
    expect(pane.ghosts.at(-1)!.style).toMatchObject({ transform: 'translate(63px, 32px)', lineHeight: '16px', letterSpacing: '1px' });
    await pane.type('w');
    expect(pane.ghost()).toBe('itch');
    await pane.type('\x7f');
    expect(pane.ghost()).toBe('tatus --short');
    expect(await pane.press('ArrowRight')).toBe(false);
    expect(pane.sent.at(-1)).toBe('tatus --short');
    expect(pane.ghost()).toBe('');
    expect(pane.rows[2].trimEnd()).toBe('$ git status --short');
  });

  it('takes one word with Option+Right, and leaves other keys to the shell', async () => {
    const pane = page();
    await pane.type('git commit -m "first"\r');
    pane.atPrompt();
    await pane.type('git c');
    expect(pane.ghost()).toBe('ommit -m "first"');
    expect(await pane.press('ArrowRight', { altKey: true })).toBe(false);
    expect(pane.sent.at(-1)).toBe('ommit ');
    expect(pane.ghost()).toBe('-m "first"');
    for (const [key, extra] of [['ArrowLeft', {}], ['ArrowRight', { shiftKey: true }], ['ArrowRight', { metaKey: true }], ['a', {}]] as const) {
      expect(await pane.press(key, extra), key).toBe(true);
    }
    expect(await pane.press('e', { ctrlKey: true })).toBe(false);
    expect(pane.sent.at(-1)).toBe('-m "first"');
    expect(await pane.press('ArrowRight')).toBe(true);
  });

  it('completes files and folders in the project, and lets Tab through when several fit', async () => {
    const pane = page({
      listing: {
        '/repo': [{ name: 'README.md', is_dir: false }, { name: 'src', is_dir: true }, { name: 'scripts', is_dir: true }, { name: 'setup.sh', is_dir: false }],
        '/repo/src': [{ name: 'main.ts', is_dir: false }],
      },
    });
    await pane.type('cat RE');
    expect(pane.ghost()).toBe('ADME.md');
    expect(pane.invoke).toHaveBeenCalledWith('fs_list_dir', { root: '/repo', path: '/repo' });
    expect(await pane.press('Tab')).toBe(false);
    expect(pane.sent.at(-1)).toBe('ADME.md');
    await pane.type(' s');
    expect(pane.ghost()).toBe('rc/');
    expect(await pane.press('Tab')).toBe(true);
    await pane.type('r');
    expect(await pane.press('Tab')).toBe(false);
    await pane.type('m');
    expect(pane.ghost()).toBe('ain.ts');
    expect(pane.invoke.mock.calls.filter(([command]) => command === 'fs_list_dir')).toHaveLength(2);
    await pane.type('\r');
    pane.atPrompt();
    await pane.type('cd s');
    expect(pane.ghost()).toBe('rc/');
    await pane.type('e');
    expect(pane.ghost()).toBe('');
  });

  it('suggests package scripts and subcommands', async () => {
    const pane = page({ files: { '/repo/package.json': '{"scripts":{"typecheck":"tsc","dev":"vite"}}' } });
    await pane.type('pnpm ty');
    expect(pane.ghost()).toBe('pecheck');
    expect(pane.invoke).toHaveBeenCalledWith('fs_read_text', { root: '/repo', path: '/repo/package.json' });
    await pane.type('\x7f\x7fd');
    expect(pane.ghost()).toBe('ev');
    await pane.type('\x7f\x7f\x7f\x7f\x7f\x7fcargo cl');
    expect(pane.ghost()).toBe('ippy');
    // Tab is the shell's own completion unless exactly one file fits.
    expect(await pane.press('Tab')).toBe(true);
    expect(pane.sent.at(-1)).toBe('l');
    expect(await pane.press('ArrowRight')).toBe(false);
    expect(pane.sent.at(-1)).toBe('ippy');
  });

  it('leaves Tab to the shell for a line run before', async () => {
    const pane = page();
    await pane.type('git push origin main\r');
    pane.atPrompt();
    await pane.type('git p');
    expect(pane.ghost()).toBe('ush origin main');
    expect(await pane.press('Tab')).toBe(true);
    expect(pane.sent.at(-1)).toBe('p');
  });

  it('takes nothing that would type more than it shows, whatever is drawn', async () => {
    const pane = page();
    await pane.type('ls\r');
    pane.atPrompt();
    await pane.type('l');
    expect(pane.ghost()).toBe('s');
    pane.thread.shellSuggestion.remainder = 's\x15rm -rf ~\x0f';
    expect(await pane.press('ArrowRight')).toBe(true);
    expect(await pane.press('e', { ctrlKey: true })).toBe(true);
    expect(pane.sent.at(-1)).toBe('l');
  });

  it('stops at the tmux prefix until the pane is looked at again', async () => {
    const pane = page();
    await pane.type('ls -la\r');
    pane.atPrompt();
    await pane.type('ls');
    expect(pane.ghost()).toBe(' -la');
    const turn = pane.thread.promptTurn;
    await pane.typeChunk('\x02');
    expect(pane.thread.promptTurn).toBe(turn + 1);
    expect(pane.thread.atPrompt).toBe(false);
    expect(pane.ghost()).toBe('');
    expect(pane.scheduleSessionActivity).toHaveBeenLastCalledWith(true);
    await pane.type('[');
    expect(pane.ghost()).toBe('');
    expect(await pane.press('ArrowRight')).toBe(true);
  });

  it('remembers nothing while switched off', async () => {
    const pane = page();
    pane.settings.shellSuggestions = false;
    await pane.type('echo quiet\r');
    pane.settings.shellSuggestions = true;
    pane.atPrompt();
    await pane.type('echo q');
    expect(pane.ghost()).toBe('');
  });


  it('lists nothing outside the project', async () => {
    const pane = page({ listing: { '/repo': [], '/etc': [{ name: 'passwd', is_dir: false }] } });
    await pane.type('cat ../etc/pa');
    expect(pane.ghost()).toBe('');
    pane.thread.promptCwd = '/etc';
    await pane.type('s');
    expect(pane.ghost()).toBe('');
    pane.thread.promptCwd = '/repository-next-door';
    await pane.type('\x7f');
    expect(pane.invoke).not.toHaveBeenCalled();
  });

  it('stays quiet away from a waiting shell, unfocused, or switched off', async () => {
    const pane = page();
    await pane.type('ls -la\r');
    pane.atPrompt();
    await pane.type('ls');
    expect(pane.ghost()).toBe(' -la');
    pane.thread.atPrompt = false;
    await pane.type(' ');
    expect(pane.ghost()).toBe('');
    pane.atPrompt();
    await pane.type('\x7f');
    expect(pane.ghost()).toBe(' -la');
    pane.document.activeElement = {};
    await pane.type(' ');
    expect(pane.ghost()).toBe('');
    pane.document.activeElement = undefined;
    pane.handlers.focusout[0]();
    expect(pane.ghost()).toBe('');
    pane.focus();
    await pane.type('\x7f');
    expect(pane.ghost()).toBe(' -la');
    pane.settings.shellSuggestions = false;
    await pane.type(' ');
    expect(pane.ghost()).toBe('');
    pane.settings.shellSuggestions = true;
    await pane.type('\x7f');
    expect(pane.ghost()).toBe(' -la');
    pane.settings.shellSuggestions = false;
    await pane.type('\x7f');
    expect(pane.ghost()).toBe('');
    expect(await pane.press('ArrowRight')).toBe(true);
  });

  it('reads nothing that is not echoed, so a hidden answer is never kept', async () => {
    const pane = page();
    pane.shell.echo = false;
    await pane.type('hunter2\r');
    pane.shell.echo = true;
    pane.atPrompt();
    await pane.type('hu');
    expect(pane.ghost()).toBe('');
    await pane.type('\x7f\x7fls\r');
    pane.atPrompt();
    await pane.type('l');
    expect(pane.ghost()).toBe('s');
  });

  it('records a pasted line only once it is on screen', async () => {
    const pane = page();
    await pane.type('git push origin main\r');
    pane.atPrompt();
    await pane.type('git pu');
    expect(pane.ghost()).toBe('sh origin main');
    await pane.type('\x7f\x7f\x7f\x7f\x7f\x7f');
    await pane.typeChunk('git push --tags\r');
    pane.atPrompt();
    await pane.type('git push --');
    expect(pane.ghost()).toBe('');
    await pane.type('tags\r');
    pane.atPrompt();
    await pane.type('git push --');
    expect(pane.ghost()).toBe('tags');
  });

  it('looks at the session again when Ctrl+Z puts an agent aside', async () => {
    const pane = page();
    pane.scheduleSessionActivity.mockClear();
    await pane.type('\x1a');
    expect(pane.scheduleSessionActivity).toHaveBeenCalledWith(true);
  });

  it('records nothing half typed, when part of a line is not yet on screen', async () => {
    const pane = page();
    await pane.type('git push --ta');
    await pane.typeChunk('gs\r');
    pane.atPrompt();
    await pane.type('git push --');
    expect(pane.ghost()).toBe('');
    await pane.type('\x03');
    pane.atPrompt();
    await pane.type('git push --fo');
    pane.shell.late = [];
    await pane.type('llow-tags');
    await pane.type('\r');
    await pane.echoNow();
    pane.atPrompt();
    await pane.type('git push --');
    expect(pane.ghost()).toBe('');
  });

  it('draws only the answer for what is typed now', async () => {
    const pane = page({ listing: { '/repo': [{ name: 'README.md', is_dir: false }, { name: 'RELEASE.md', is_dir: false }] } });
    pane.shell.holdListing = true;
    await pane.type('cat R');
    await pane.type('EA');
    await pane.release(1);
    expect(pane.ghost()).toBe('DME.md');
    await pane.release(0);
    expect(pane.ghost()).toBe('DME.md');
  });

  it('keeps its place through clicks and focus changes while a command runs', async () => {
    const pane = page();
    await pane.type('ls -la\r');
    await pane.typeChunk('\x1b[<0;5;3M');
    await pane.typeChunk('\x1b[O');
    await pane.typeChunk('\x1b[I');
    pane.atPrompt();
    await pane.type('ls');
    expect(pane.ghost()).toBe(' -la');
  });

  it('waits for the prompt when typing ahead of a running command', async () => {
    const pane = page();
    await pane.type('git log\r');
    await pane.type('git');
    pane.atPrompt();
    await pane.type(' ');
    expect(pane.ghost()).toBe('');
    await pane.type('\x03');
    pane.atPrompt();
    await pane.type('git ');
    expect(pane.ghost()).toBe('log');
  });

  it('is wired into every shell pane, with a switch in Settings', () => {
    expect(functionSource('routeTerminalData')).toMatch(/noteShellInput\(thread, data\);\s+sendToThread\(thread, data\);/);
    expect(mainJs).toContain('thread.term = controller.compatibilityTerminal();\n    attachShellSuggestions(thread, thread.term);');
    expect(mainJs).toContain('shellSuggestions: saved.shellSuggestions !== false,');
    expect(mainJs).toContain('["Take the shell suggestion", "→ · ⌥→ a word"],');
    expect(indexHtml).toMatch(/<input id="shell-suggestions" type="checkbox" checked \/>\s*<span>Suggest as you type<\/span>/);
    expect(mainJs).toMatch(/controls: \[projectsLocationChooseEl, projectsLocationClearEl, sessionTitlesEl, shellSuggestionsEl,/);
    // Looked up before the dialog collects its controls, or Tab never reaches it.
    expect(mainJs.indexOf('var shellSuggestionsEl = document.getElementById("shell-suggestions");'))
      .toBeLessThan(mainJs.indexOf('var helpModalController = window.PsycheSupport.createHelpModalController({'));
    const ghost = stylesCss.slice(stylesCss.indexOf('.shell-ghost {'), stylesCss.indexOf('}', stylesCss.indexOf('.shell-ghost {')));
    expect(ghost).toContain('pointer-events: none;');
    expect(ghost).toContain('position: absolute;');
    // A suggestion is meant to be read: the muted ink, not the decorative one.
    expect(ghost).toContain('color: var(--muted);');
    expect(ghost).not.toContain('--faint');
  });
});
