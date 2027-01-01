// Exercise the checked-in Tauri frontend. Only IPC is simulated, so no
// installed provider, live project, login or system clipboard is needed.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webkit } from '@playwright/test';

const root = process.env.AGY_CANDIDATE || fileURLToPath(new URL('../../../', import.meta.url));
export const entry = pathToFileURL(join(root, 'native/desktop/psyche-build-tauri/web/index.html'));
let browser;
let home;

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'agy-web-'));
  browser = await webkit.launch({
    executablePath: process.env.AGY_WEBKIT,
    env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' },
  });
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    if (home) await rm(home, { recursive: true, force: true });
  }
});

function installBridge() {
  const fixture = window.fixture = {
    terms: [], resizes: [], acks: [], sessions: [], starts: [], writes: [],
    listeners: {}, inspections: [], files: [], violations: [], dropTargets: [],
  };
  // Keep access to the real xterm buffer without replacing its renderer.
  let terminal;
  Object.defineProperty(window, 'Terminal', {
    configurable: true,
    get: () => terminal,
    set(Base) {
      terminal = class extends Base {
        constructor(...args) {
          super(...args);
          fixture.terms.push(this);
        }
      };
    },
  });
  window.__TAURI__ = {
    core: {
      async invoke(name, args) {
        switch (name) {
          case 'app_environment': return { main_document: 1, home: '/fake', acceptance_profile: true };
          case 'native_project_open': return { root: fixture.root ?? '/sample', needsGit: false };
          case 'canonical_project_path': return args.root;
          case 'native_session_create': fixture.sessions.push(args.request); return true;
          case 'plugin:dialog|open':
            if (fixture.holdPicker) {
              await new Promise(resolve => { fixture.releasePicker = resolve; });
            }
            return fixture.files;
          case 'terminal_file_stamps':
            fixture.inspections.push(args);
            if (fixture.holdInspection) {
              await new Promise(resolve => { fixture.releaseInspection = resolve; });
            }
            return args.paths.map(() => fixture.stamp ?? 'unchanged');
          case 'pty_start':
            fixture.violations.push('unexpected direct launch');
            return null;
          case 'pty_attach': {
            const generation = fixture.starts.length + 2;
            fixture.starts.push({ ...args.options, generation, sequence: 0 });
            return { generation };
          }
          case 'pty_write':
            fixture.writes.push(args);
            if (fixture.holdWrite) {
              fixture.holdWrite = false;
              return new Promise((_, reject) => {
                fixture.rejectWrite = () => reject(new Error('synthetic write failure'));
              });
            }
            return true;
          case 'pty_ack': fixture.acks.push(args); return true;
          case 'pty_resize': fixture.resizes.push(args); return true;
          case 'native_session_activity':
            return fixture.sessions.map(({ id }, index) => ({
              id, agent: index === 0 ? fixture.agent ?? null : null,
            }));
          case 'native_session_list':
          case 'git_worktrees':
          case 'agent_skills': return [];
          case 'update_status':
          case 'runtime_diagnostics':
          case 'workspace_load':
          case 'workspace_metrics':
          case 'workspace_save':
          case 'native_project_reconcile':
          case 'native_project_close':
          case 'native_session_stop':
          case 'browser_hide_all_except':
          case 'control_state':
          case 'pty_set_visibility':
          case 'pty_stop': return null;
          default:
            fixture.violations.push('unexpected IPC: ' + name);
            return null;
        }
      },
    },
    event: {
      async listen(name, listener) {
        if (name === 'pty:data-batch' && fixture.listeners[name]) {
          fixture.violations.push('duplicate PTY subscription');
        }
        fixture.listeners[name] = listener;
        return () => { delete fixture.listeners[name]; };
      },
    },
    webview: {
      getCurrentWebview: () => ({
        async onDragDropEvent(handler) {
          fixture.dropTargets.push('webview');
          fixture.drop = handler;
        },
      }),
    },
    window: {
      getCurrentWindow: () => ({
        scaleFactor: async () => devicePixelRatio,
        async onDragDropEvent(handler) {
          fixture.dropTargets.push('window');
          fixture.drop = handler;
        },
        async onScaleChanged() {},
        async onCloseRequested() {},
        async onResized() {},
        async onFocusChanged() {},
      }),
    },
  };
}

export function scenario(name, run, { deviceScaleFactor = 1 } = {}) {
  test(name, { timeout: 30000 }, async t => {
    const page = await browser.newPage({
      offline: true, deviceScaleFactor, viewport: { width: 1100, height: 720 }, reducedMotion: 'reduce',
    });

    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => {
      // Report the source location even on a locator timeout. Avoid absolute
      // file URLs, arbitrary thrown values and terminal content in diagnostics.
      const frames = error.stack?.match(/[\w.-]+\.m?js:\d+:\d+/g) ?? [];
      errors.push([error.name, ...frames.slice(0, 4)].join(' '));
      // A failing test body can mask the after-hook assertion.
      t.diagnostic('uncaught frontend errors: ' + errors.at(-1));
    });
    t.after(async () => {
      await page.close();
      assert.deepEqual(errors, [], 'uncaught frontend errors: ' + errors.join(', '));
    });
    await page.addInitScript(installBridge);
    await page.goto(entry.href);
    await page.locator('#add-project-folder').click();
    await page.locator('.xterm-screen').first().click();
    await page.waitForFunction(() => fixture.starts.length);
    await run(page);
    // Observe delayed IPC after the final assertion, including negative cases.
    // Use the host clock so a frozen page clock cannot stall teardown.
    await new Promise(resolve => setTimeout(resolve, 150));
    const { sessions, clients, violations, pending } = await page.evaluate(() => ({
      sessions: fixture.sessions.map(session => session.id),
      clients: fixture.starts.map(client => [client.threadId, client.sessionId, client.document]),
      violations: fixture.violations,
      pending: fixture.writes.length,
    }));
    assert.deepEqual(violations, []);
    assert.deepEqual(clients, sessions.map(id => [id, id, 1]));
    assert.equal(pending, 0, 'unexpected extra input');
  });
}

export async function expectInput(page, expected, pane = 0) {
  if (expected) {
    await page.waitForFunction(
      length => fixture.writes.reduce((sum, write) => sum + write.bytes.length, 0) >= length,
      Buffer.byteLength(expected),
    );
  }
  const { writes, threadId, generation } = await page.evaluate(index => ({
    writes: fixture.writes.splice(0),
    threadId: fixture.sessions[index].id,
    generation: fixture.starts[index].generation,
  }), pane);
  for (const write of writes) {
    assert.equal(write.threadId, threadId);
    assert.equal(write.generation, generation);
  }
  assert.deepEqual(Buffer.from(writes.flatMap(write => write.bytes)), Buffer.from(expected));
}

export async function output(page, text, pane = 0) {
  const bytes = Buffer.from(text);
  const batch = await page.evaluate(({ pane, bytesBase64, byteCount }) => {
    const client = fixture.starts[pane];
    const id = {
      threadId: fixture.sessions[pane].id, generation: client.generation, sequence: ++client.sequence,
    };
    fixture.listeners['pty:data-batch']({ payload: { ...id, bytesBase64, byteCount } });
    return id;
  }, { pane, bytesBase64: bytes.toString('base64'), byteCount: bytes.length });
  await page.waitForFunction(({ threadId, sequence, generation }) =>
    fixture.acks.some(ack =>
      ack.threadId === threadId && ack.sequence === sequence && ack.generation === generation), batch);
}

export function visible(page, pane = 0) {
  return page.evaluate(i => {
    const term = fixture.terms[i];
    const buffer = term.buffer.active;
    return Array.from({ length: term.rows }, (_, row) =>
      buffer.getLine(buffer.viewportY + row)?.translateToString(true)).filter(Boolean);
  }, pane);
}

export async function enterAgy(page) {
  await page.evaluate(() => { fixture.agent = 'agy'; });
  await page.keyboard.type('agy');
  await page.keyboard.press('Enter');
  await page.locator('.terminal-pane-glyph[aria-label="Antigravity"]').first().waitFor();
  await expectInput(page, 'agy\r');
}
