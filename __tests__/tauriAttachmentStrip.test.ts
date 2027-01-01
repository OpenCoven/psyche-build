import { readFileSync } from 'node:fs';
import { readShellFunction } from './tauriMainHarness.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { mountAttachments } = await import(pathToFileURL(resolve(
  'native/desktop/psyche-build-tauri/web/input/attachment-strip.mjs',
)).href);

class ElementStub {
  children: ElementStub[] = [];
  hidden = false;
  dataset = {};
  textContent = '';
  handlers = new Map<string, () => unknown>();
  focus() {}
  addEventListener(name: string, handler: () => unknown) { this.handlers.set(name, handler); }
  setAttribute() {}
  prepend(child: ElementStub) { this.children.unshift(child); }
  appendChild(child: ElementStub) { this.children.push(child); }
  replaceChildren(...children: ElementStub[]) { this.children = children; }
  querySelector() { return this.children[1]; }
  click() { return this.handlers.get('click')!(); }
  action(label: string) { return this.children.find(child => child.textContent === label)!.click(); }
}

function fixture(selected = () => true) {
  vi.stubGlobal('document', { createElement: () => new ElementStub() });
  const header = new ElementStub(), body = new ElementStub();
  const thread = { id: 'a', projectId: 'p', worktreePath: '/p', ptyGeneration: 2, ptyLifecycleToken: 1,
    status: 'running', ptyStarted: true, terminalController: { focus: vi.fn() } };
  const pick = vi.fn(async () => ['/p/a b.png']);
  const inspect = vi.fn(async (paths: string[]) => paths.map(() => 'stamp'));
  const notice = vi.fn();
  const writes: string[] = [];
  const send = vi.fn(async (text: string, check: () => Promise<boolean>) => {
    if (!await check()) return false;
    writes.push(text);
    return true;
  });
  const strip = mountAttachments({ header, body, thread, current: () => selected() ? thread : null, pick, inspect, notice, send });
  return { trigger: header.children[0], row: body.children[0], thread, strip, pick, inspect, writes, notice, send };
}

afterEach(() => vi.unstubAllGlobals());

describe('terminal selection strip', () => {
  it.each(['shell', 'replacement', 'return', 'interrupt', 'generic'])('checks the original CLI context during inspection (%s)', async mode => {
    const f = fixture();
    const thread = Object.assign(f.thread, { agent: 'copilot' as string | null, atPrompt: false, promptTurn: 1, foregroundRevision: 1 });
    f.trigger.click();
    f.row.action('Copilot');
    await f.row.action('Choose files…');
    const insertion = f.row.action(mode === 'generic' ? 'Insert paths' : 'Copilot references');
    if (mode === 'interrupt') thread.promptTurn++;
    else if (mode === 'return') thread.foregroundRevision++;
    else {
      thread.agent = mode === 'replacement' ? 'claude' : null;
      thread.atPrompt = !thread.agent;
    }
    await insertion;
    expect(f.writes).toHaveLength(mode === 'generic' ? 1 : 0);
  });

  it.each([true, false])('announces rejection without reading private paths (mixed: %s)', async mixed => {
    const f = fixture();
    await f.strip.drop([...(mixed ? ['/p/a.png'] : []), '/elsewhere/private.txt']);
    expect(f.row.children[0].textContent).toBe(mixed
      ? '1 selected · some files rejected · text only'
      : '0 selected · all files rejected');
  });

  it('stages mixed Finder items, removes one and inserts only explicit shell text once', async () => {
    const f = fixture();
    await f.strip.drop(['/p/a.png', "/p/b's 雪.txt", '/elsewhere/x']);
    expect(f.writes).toEqual([]);
    expect(f.row.children[0].textContent).toContain('2 selected');
    f.row.children[1].click();
    await f.row.action('Insert paths');
    expect(f.writes).toEqual(["'/p/b'\\''s 雪.txt'"]);
    expect(f.row.hidden).toBe(true);
  });
  it('rejects a changed generation during picking without validation or focus', async () => {
    const f = fixture();
    f.trigger.click();
    const result = f.row.action('Choose files…');
    f.thread.ptyGeneration++;
    await result;
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.row.hidden).toBe(true);
    expect(f.thread.terminalController.focus).not.toHaveBeenCalled();
  });
  it('cancels during a drop and does not restore a stale selection', async () => {
    const f = fixture();
    const pending = f.strip.drop(['/p/a.png']);
    f.row.action('Cancel');
    await pending;
    expect(f.row.hidden).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
  });
  it('checks file identity again and refuses a changed file', async () => {
    const f = fixture();
    await f.strip.drop(['/p/a.png']);
    f.inspect.mockResolvedValueOnce(['other']);
    await f.row.action('Insert paths');
    expect(f.writes).toEqual([]);
    expect(f.row.children[0].textContent).toContain('changed');
  });
  it('does not retry uncertain delivery', async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async (_, check) => { await check(); throw Error('lost'); });
    await f.strip.drop(['/p/a.png']);
    await f.row.action('Insert paths');
    expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('uncertain'));
    expect(f.row.hidden).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it('leaves clipboard paste and startup to the user', () => {
    const f = fixture();
    f.trigger.click();
    f.row.action('Codex');
    f.row.action('Startup images');
    f.row.action('Image paste shortcut');
    expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('Control-V'));
    expect(f.send).not.toHaveBeenCalled();
    expect(f.pick).not.toHaveBeenCalled();
  });
});

describe('explicit provider choice', () => {
  it.each(['Claude', 'Antigravity', 'Copilot', 'Grok', 'Codex'])('keeps %s references user initiated', async label => {
    const f = fixture();
    f.trigger.click();
    f.row.action(label);
    expect(f.writes).toEqual([]);
    await f.row.action('Choose files…');
    expect(f.writes).toEqual([]);
    await f.row.action(label + ' references');
    expect(f.writes).toEqual([(label === 'Codex' ? '@' : '') + "'/p/a b.png'"]);
  });
  it('declines mixed provider batches without converting them to shell writes', async () => {
    const f = fixture();
    await f.strip.drop(['/p/a.png', '/p/b.txt']);
    f.row.action('Claude');
    await f.row.action('Claude references');
    expect(f.writes).toEqual([]);
    expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('one type'));
  });
});
it('requires explicit single-image paste intent and never adds Enter', async () => {
  const f = fixture();
  await f.strip.drop(["/p/a b's.png"]);
  f.row.action('Codex');
  expect(f.writes).toEqual([]);
  await f.row.action('Paste image path');
  expect(f.writes).toEqual(["'/p/a b'\\''s.png'"]);
  expect(f.send).toHaveBeenCalledWith(f.writes[0], expect.any(Function), expect.any(Function), true);
  expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('preview'));
});

it('bounds review height and wraps controls instead of clipping them horizontally', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync('native/desktop/psyche-build-tauri/web/styles.css', 'utf8');
  const rule = css.match(/\.attachment-strip:not\(\[hidden\]\)\s*\{([^}]*)\}/)?.[1];
  expect(rule).toContain('flex-wrap: wrap');
  expect(rule).toMatch(/max-height: min\(/);
});

it('releases the input queue on cancellation even if file inspection stalls', async () => {
  const f = fixture();
  await f.strip.drop(['/p/a.png']);
  f.inspect.mockImplementationOnce(() => new Promise<string[]>(() => {}));
  const result = f.row.action('Insert paths');
  f.row.action('Cancel');
  expect(await Promise.race([Promise.resolve(result).then(() => 'released'),
    new Promise(resolve => setTimeout(() => resolve('blocked'), 100))])).toBe('released');
  expect(f.writes).toEqual([]);
});

it('does not offer cancellation once a write has started', async () => {
  const f = fixture();
  await f.strip.drop(['/p/a.png']);
  let cancelVisible = true;
  f.send.mockImplementationOnce(async (_, verify) => {
    await verify();
    cancelVisible = f.row.children.some(item => item.textContent === 'Cancel');
    throw Error('lost');
  });
  await f.row.action('Insert paths');
  expect(cancelVisible).toBe(false);
  expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('uncertain'));
});

it('restores keyboard reachability when WebKit routes a control click through the body', () => {
  const f = fixture();
  const body = new ElementStub();
  let active = body;
  vi.stubGlobal('document', { createElement: () => new ElementStub(), body,
    get activeElement() { return active; } });
  Object.assign(f.row, { contains: (node: ElementStub) => f.row.children.includes(node) });
  f.trigger.click();
  const control = f.row.children.find(item => item.textContent === 'Codex')!;
  const focus = vi.fn(() => { active = control; });
  Object.assign(control, { focus, isConnected: true });
  control.click();
  expect(focus).toHaveBeenCalledTimes(1);
});

it('warns once on project switch during an unconfirmed write without replay', async () => {
  const { readFileSync } = await import('node:fs');
  const { readShellFunction } = await import('./tauriMainHarness.js');
  const source = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');
  const f = fixture();
  await f.strip.drop(['/p/a.png']);
  const state = { activeProjectId: 'p', threads: [{ attachments: f.strip }] };
  const switchProject = Function('state', 'syncFilesPanelScope',
    'return (' + readShellFunction(source, 'assignActiveProjectId') + ')')(state, () => {});
  let release!: () => void;
  const write = new Promise<void>(resolve => { release = resolve; });
  f.send.mockImplementationOnce(async (_, check) => {
    if (!await check()) return false;
    f.thread.ptyGeneration++;
    switchProject('q', { resetAgentControl: false });
    await write;
    throw Error('reply lost');
  });
  const result = f.row.action('Insert paths');
  await vi.waitFor(() => expect(state.activeProjectId).toBe('q'));
  release();
  await result;
  expect(f.notice).toHaveBeenCalledTimes(1);
  expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('during delivery'));
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.thread.terminalController.focus).not.toHaveBeenCalled();
});

describe('pane hover during attachment review', () => {
  const source = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');
  const guard = Function('document', 'editingContext', 'return (' + readShellFunction(source, 'hoverFocusBlocked') + ')()');
  function blocked(row: ElementStub, triggerFocused = false) {
    const doc = {
      body: { classList: { contains: () => false } },
      activeElement: { tagName: 'BUTTON', closest: (selector: string) => triggerFocused && selector === '.terminal-attach' },
      querySelector: (selector: string) => selector === '.attachment-strip:not([hidden])' && !row.hidden,
    };
    return guard(doc, null);
  }

  it('keeps keyboard navigation and review through picker and verification, then releases hover', async () => {
    const f = fixture();
    expect(blocked(f.row)).toBe(false);
    expect(blocked(f.row, true)).toBe(true);
    f.trigger.click();
    expect(blocked(f.row)).toBe(true);
    const picked = f.row.action('Choose files…');
    expect(blocked(f.row)).toBe(true);
    await picked;
    expect(blocked(f.row)).toBe(true);
    f.row.action('Copilot');
    const delivery = f.row.action('Copilot references');
    expect(blocked(f.row)).toBe(true);
    await delivery;
    expect(blocked(f.row)).toBe(false);
    expect(f.writes).toHaveLength(1);
  });

  it('protects a drop until explicit cancellation without writing', async () => {
    const f = fixture();
    await f.strip.drop(['/p/a.png']);
    expect(blocked(f.row)).toBe(true);
    f.row.action('Cancel');
    expect(blocked(f.row)).toBe(false);
    expect(f.writes).toEqual([]);
  });
});

it('moves focus into drop review before inspection and respects a later focus change', async () => {
  const f = fixture();
  const terminal = new ElementStub();
  let active = terminal;
  vi.stubGlobal('document', { createElement: () => new ElementStub(),
    get activeElement() { return active; } });
  Object.assign(f.thread, { pane: { contains: (node: ElementStub) => node === terminal } });
  Object.assign(f.row, { contains: (node: ElementStub) => f.row.children.includes(node) });
  const focus = vi.spyOn(ElementStub.prototype, 'focus').mockImplementation(function (this: ElementStub) {
    active = this;
  });
  try {
    const review = f.strip.drop(['/p/a.png']);
    expect(active.textContent).toBe('Cancel');
    const elsewhere = new ElementStub();
    active = elsewhere;
    await review;
    expect(active).toBe(elsewhere);
    expect(f.writes).toEqual([]);
  } finally {
    focus.mockRestore();
  }
});

it('invalidates a pending write when Files takes focus even if the terminal is reselected', async () => {
  const state = { activeThreadId: 'a', activeProjectId: 'p', threads: [] as unknown[] };
  const f = fixture(() => state.activeThreadId === 'a');
  state.threads.push(f.thread);
  Object.assign(f.thread, { attachments: f.strip });
  const source = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');
  const focusFiles = Function('state', 'findProject', 'paneLayoutFor', 'PsychePanes', 'refreshSidebar',
    'return (' + readShellFunction(source, 'focusCanvasSurface') + ')')(
    state, () => null, () => ({ root: {} }), { findLeafByThreadId: () => ({ id: 'files' }), leafIds: () => [] }, () => {},
  );
  await f.strip.drop(['/p/a.png']);
  const delivery = f.row.action('Insert paths');
  expect(focusFiles({ kind: 'files', id: 'files', projectId: 'p' })).toBe(true);
  state.activeThreadId = 'a';
  f.strip.cancelIfStale();
  await delivery;
  expect(f.writes).toEqual([]);
  expect(f.row.hidden).toBe(true);
});

it.each(['picker', 'delivery'])('preserves focus in another input after delayed %s', async stage => {
  const f = fixture();
  const doc = { createElement: () => new ElementStub(), body: new ElementStub(), activeElement: new ElementStub() };
  vi.stubGlobal('document', doc);
  f.trigger.click();
  if (stage === 'picker') f.pick.mockResolvedValueOnce([]);
  await f.row.action('Choose files…');
  if (stage === 'delivery') await f.row.action('Insert paths');
  expect(f.thread.terminalController.focus).not.toHaveBeenCalled();
});

it('distinguishes same-named project files and withholds outside directories', async () => {
  const f = fixture();
  await f.strip.drop(['/p/one/a.txt', '/p/two/a.txt', '/outside/a.txt']);
  const labels = f.row.children.map(child => child.textContent).join(' ');
  expect(labels).toContain('one/a.txt');
  expect(labels).toContain('two/a.txt');
  expect(labels).not.toContain('outside/');
});

it('explains that a workspace without a verified project binding cannot select files', async () => {
  const f = fixture();
  f.inspect.mockRejectedValueOnce('Project unavailable');
  await f.strip.drop(['/p/a.png']);
  expect(f.row.children[0].textContent).toContain('open this workspace as a project');
  expect(f.writes).toEqual([]);
});

it('offers a fresh terminal for missing workspace proof but retries busy inspection', async () => {
  const f = fixture();
  f.inspect.mockRejectedValueOnce('Terminal workspace unavailable');
  await f.strip.drop(['/p/a.png']);
  expect(f.row.children[0].textContent).toContain('new terminal');
  expect(f.row.children.map(item => item.textContent)).not.toContain('Retry');
  f.row.action('Cancel');
  f.inspect.mockRejectedValueOnce('File inspection busy');
  await f.strip.drop(['/p/a.png']);
  expect(f.row.children.map(item => item.textContent)).toContain('Retry');
  expect(f.writes).toEqual([]);
});

it('refreshes the accessible attachment target when the pane name changes', () => {
  const f = fixture();
  const update = vi.spyOn(f.trigger, 'setAttribute');
  const source = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');
  const code = ['syncThreadPaneMetadata', 'nameSession', 'renameThread']
    .map(name => readShellFunction(source, name)).join('\n');
  const { nameSession, renameThread } = Function(
    'findThread', 'state', 'PsycheSessions', 'paneLayoutForThread', 'saveWorkspaceSoon',
    code + '\nreturn { nameSession, renameThread };',
  )(() => f.thread, {}, { agentMark: () => null }, () => null, () => {});
  Object.assign(f.thread, { attachments: f.strip });
  nameSession(f.thread, 'Automatic title', 'auto');
  expect(update).toHaveBeenLastCalledWith('aria-label', 'Attach to Automatic title');
  renameThread(f.thread.id, 'Renamed session');
  expect(update).toHaveBeenLastCalledWith('aria-label', 'Attach to Renamed session');
});

it('restores review focus after a remount only for the same current selection', async () => {
  const f = fixture();
  await f.strip.drop(['/p/a.png']);
  const control = f.row.children[1];
  const focus = vi.spyOn(control, 'focus');
  Object.assign(control, { isConnected: true });
  Object.assign(f.row, { contains: (node: ElementStub) => f.row.children.includes(node) });
  const doc = { activeElement: control, body: new ElementStub() };
  vi.stubGlobal('document', doc);
  const restore = f.strip.captureFocus();
  doc.activeElement = doc.body;
  restore();
  expect(focus).toHaveBeenCalledTimes(1);
  doc.activeElement = new ElementStub();
  restore();
  doc.activeElement = doc.body;
  f.thread.ptyGeneration++;
  restore();
  expect(focus).toHaveBeenCalledTimes(1);
  expect(f.writes).toEqual([]);
});
