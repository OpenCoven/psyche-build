import { captureTarget, targetMatches, reviewFiles, verifyFiles } from './attachments.mjs';
import { quotePosixPath } from './terminal-drop.mjs';
import { planProviderInput } from './provider-registry.mjs';

function button(label, action) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.addEventListener('click', action);
  return node;
}

export function mountAttachments({ header, body, thread, current, pick, inspect, send, notice }) {
  const strip = document.createElement('div');
  strip.className = 'attachment-strip';
  strip.hidden = true;
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Review terminal attachments');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  body.prepend(strip);
  let pending;
  const active = op => !!op && pending === op && targetMatches(op.target, current());
  function dismiss(restore = false) {
    const focus = restore && active(pending);
    pending = null;
    strip.hidden = true;
    strip.replaceChildren();
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) thread.terminalController?.focus();
  }
  function stale(op) {
    if (active(op)) return false;
    if (pending === op) {
      dismiss();
      notice('Terminal changed. Selection cancelled.');
    }
    return true;
  }
  function show(op, message, controls) {
    strip.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    strip.replaceChildren(status, ...controls, button('Cancel', () => dismiss(true)));
    status.textContent = message;
    strip.setAttribute('aria-busy', String(op.busy));
  }
  function review(op) {
    const selected = op.rows.filter(row => !row.error);
    const controls = op.rows.map(row => {
      const label = row.name + ' · ' + (row.error || row.kind);
      const remove = button(label + ' ×', () => {
        op.rows = op.rows.filter(other => other !== row);
        if (op.rows.length) review(op);
        else dismiss(true);
      });
      remove.title = label;
      remove.setAttribute('aria-label', 'Remove ' + label);
      remove.className = 'attachment-item';
      if (row.error) remove.dataset.rejected = 'true';
      return remove;
    });
    if (selected.length) {
      controls.push(button('Insert paths', () => insert(op, false)));
      controls.push(button('Codex references', () => insert(op, true)));
    }
    controls.push(button('Clear', () => menu(op)));
    if (selected.length !== op.rows.length) controls.push(button('Retry', () => choose(op)));
    show(op, selected.length + ' selected · text only', controls);
  }
  async function insert(op, codex) {
    if (stale(op) || op.busy) return;
    const rows = op.rows.filter(row => !row.error);
    if (codex) {
      const plan = planProviderInput('codex', { version: 1, intent: 'reference', source: op.source,
        capabilities: ['reference'], items: rows.map((row, i) => ({ id: String(i), kind: row.kind })) });
      if (plan.status !== 'planned' || plan.effect !== 'reference') return;
    }
    const text = rows.map(row => (codex ? '@' : '') + quotePosixPath(row.path)).join(' ');
    op.busy = true;
    show(op, 'Checking files…', []);
    let attempted = false;
    try {
      const delivered = await send(text, async () => {
        if (!active(op) || !await verifyFiles(rows, inspect) || !active(op)) return false;
        attempted = true;
        return true;
      }, () => active(op));
      if (stale(op)) return;
      if (delivered) {
        dismiss(true);
        notice('Inserted text only. Check the draft before submitting.');
        return;
      }
    } catch { /* Report bounded status only. */ }
    if (stale(op)) return;
    op.busy = false;
    if (attempted) {
      dismiss();
      notice('Delivery uncertain. Inspect the terminal before continuing.');
    } else {
      show(op, 'Selection changed or unavailable', [button('Choose again', () => choose(op))]);
    }
  }
  async function choose(op, dropped) {
    if (op.busy || stale(op)) return false;
    op.busy = true;
    op.source = dropped ? 'drop' : 'picker';
    show(op, 'Selecting files…', []);
    try {
      const paths = dropped || await pick(op.target.worktreePath);
      if (stale(op)) return false;
      if (!paths?.length) { dismiss(true); return false; }
      op.rows = await reviewFiles(paths, op.target.worktreePath, inspect);
      if (stale(op)) return false;
      op.busy = false;
      review(op);
      return true;
    } catch {
      if (!stale(op)) {
        op.busy = false;
        show(op, 'Files unavailable', [button('Retry', () => choose(op))]);
      }
      return false;
    }
  }
  function menu(op) {
    op.rows = [];
    show(op, 'Attach', [
      button('Choose files…', () => choose(op)),
      button('Paste image in Codex', () => {
        if (stale(op)) return;
        dismiss(true);
        notice('In the Codex composer, press Control-V yourself to paste an image. Check the preview.');
      }),
      button('Startup images', () => {
        if (stale(op)) return;
        notice('In a new shell, use codex --image FILE with an initial prompt. Nothing was sent.');
      }),
    ]);
  }
  function start(paths) {
    if (pending?.busy) return false;
    const target = captureTarget(thread);
    if (!target || !targetMatches(target, current())) {
      notice('Focus a running terminal in this project first.');
      return false;
    }
    if (pending) {
      if (!paths) dismiss(true);
      else notice('Finish or cancel the current selection first.');
      return false;
    }
    pending = { target, busy: false };
    if (paths) return choose(pending, paths);
    menu(pending);
    strip.querySelector('button')?.focus();
    return true;
  }
  const trigger = button('', () => start());
  trigger.className = 'terminal-attach';
  trigger.title = 'Attach project files or paste an image in Codex';
  trigger.setAttribute('aria-label', 'Attach to ' + thread.name);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M21 11 12 20a6 6 0 0 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8L15 5.8"/></svg><span>Attach</span>';
  header.appendChild(trigger);
  strip.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    }
  });
  return { drop: start, cancelIfStale: () => { if (pending) stale(pending); }, dismiss };
}
