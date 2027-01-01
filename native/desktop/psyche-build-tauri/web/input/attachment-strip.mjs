import { captureTarget, targetMatches, reviewFiles, verifyFiles } from './attachments.mjs';
import { quotePosixPath } from './terminal-drop.mjs';
import { planProviderInput } from './provider-registry.mjs';

const names = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity', copilot: 'Copilot', grok: 'Grok' };

function button(label, action) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.addEventListener('click', () => {
    // WebKit can leave focus on the body after a pointer click. Anchor it
    // inside this strip before show() replaces the explicit navigation target.
    if (node.isConnected && document.activeElement === document.body) node.focus({ preventScroll: true });
    return action();
  });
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
    pending?.cancelCheck?.();
    pending = null;
    strip.hidden = true;
    strip.replaceChildren();
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) thread.terminalController?.focus();
  }
  function finish() {
    // A picker or write reply can arrive after the user moved to another input.
    const focused = document.activeElement;
    dismiss(!focused || focused === document.body || strip.contains?.(focused));
  }
  function stale(op) {
    if (active(op)) return false;
    if (pending === op) {
      dismiss();
      notice(op.committed ? 'Terminal changed during delivery. Inspect the original terminal.'
        : 'Terminal changed. Selection cancelled.');
    }
    return true;
  }
  function show(op, message, controls) {
    const restoreControl = strip.contains?.(document.activeElement);
    strip.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    strip.replaceChildren(status, ...controls);
    if (!op.committed) strip.appendChild(button('Cancel', () => dismiss(true)));
    status.textContent = message;
    strip.setAttribute('aria-busy', String(op.busy));
    if (restoreControl && !op.committed) strip.querySelector('button')?.focus();
  }
  function providers(op) {
    return Object.entries(names).map(([key, label]) => button(label, () => {
      if (stale(op) || op.busy) return;
      op.provider = key;
      op.foreground = { turn: thread.promptTurn, agent: thread.agent, prompt: thread.atPrompt === true, revision: thread.foregroundRevision };
      if (op.rows.length) review(op);
      else menu(op);
    }));
  }
  function review(op) {
    const selected = op.rows.filter(row => !row.error);
    const controls = op.rows.map(row => {
      const ambiguous = !row.error && selected.some(other => other !== row && other.name === row.name);
      const name = ambiguous ? row.path.slice(op.target.worktreePath.length + 1) : row.name;
      const label = name + ' · ' + (row.error || row.kind);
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
      const actions = [button('Insert paths', () => insert(op, null))];
      if (op.provider) {
        actions.push(button(names[op.provider] + ' references', () => insert(op, op.provider)));
        if (op.provider === 'codex' && selected.length === 1 && selected[0].kind === 'image') {
          actions.push(button('Paste image path', () => insert(op, 'codex', true)));
        }
        actions.push(button('Change CLI', () => { op.provider = null; review(op); }));
      } else {
        actions.push(...providers(op));
      }
      controls.push(...actions);
    }
    controls.push(button('Clear', () => menu(op)));
    const rejected = selected.length !== op.rows.length;
    if (rejected) controls.push(button('Retry', () => choose(op)));
    const summary = !selected.length && rejected ? '0 selected · all files rejected'
      : selected.length + ' selected · ' + (rejected ? 'some files rejected · ' : '') + 'text only';
    show(op, summary, controls);
  }
  async function insert(op, provider, imagePaste = false) {
    if (stale(op) || op.busy) return;
    const sameContext = () => !provider || (op.foreground.revision === thread.foregroundRevision &&
      op.foreground.turn === thread.promptTurn && op.foreground.agent === thread.agent && (op.foreground.prompt || !thread.atPrompt));
    const canSend = () => active(op) && sameContext();
    const rows = op.rows.filter(row => !row.error);
    if (provider) {
      if (new Set(rows.map(row => row.kind)).size > 1) {
        notice('Select one type of file for a CLI reference.');
        return;
      }
      const plan = planProviderInput(provider, { version: 1, intent: 'reference', source: op.source,
        capabilities: ['reference'], items: rows.map((row, i) => ({ id: String(i), kind: row.kind })) });
      if (plan.status !== 'planned' || plan.effect !== 'reference') {
        notice('This CLI does not support the selected reference.');
        return;
      }
    }
    const text = rows.map(row => (provider === 'codex' && !imagePaste ? '@' : '') + quotePosixPath(row.path)).join(' ');
    op.busy = true;
    show(op, 'Checking files…', []);

    try {
      const delivered = await send(text, async () => {
        if (!canSend()) return false;
        // Release the queued input slot even if native storage stops answering.
        // A late metadata reply has no authority to resume this operation.
        let timeout;
        const cancelled = new Promise(resolve => {
          op.cancelCheck = () => resolve(false);
          timeout = setTimeout(op.cancelCheck, 1500);
        });
        try {
          if (!await Promise.race([verifyFiles(rows, inspect), cancelled]) || !canSend()) return false;
        } finally {
          clearTimeout(timeout);
          op.cancelCheck = null;
        }
        op.committed = true;
        show(op, 'Sending to terminal…', []);
        return true;
      }, canSend, imagePaste);
      if (stale(op)) return;
      if (delivered) {
        finish();
        notice(imagePaste
          ? 'Pasted a path. Check Codex for an image preview before submitting.'
          : 'Inserted text only. Check the draft before submitting.');
        return;
      }
    } catch { /* Report bounded status only. */ }
    if (stale(op)) return;
    op.busy = false;
    if (op.committed) {
      dismiss();
      notice('Delivery uncertain. Inspect the terminal before continuing.');
    } else if (!sameContext()) {
      dismiss();
      notice('Terminal activity changed. Check the foreground CLI and attach again.');
    } else {
      show(op, imagePaste ? 'File or bracketed paste unavailable' : 'Selection changed or unavailable', [button('Choose again', () => choose(op))]);
    }
  }
  async function choose(op, dropped) {
    if (op.busy || stale(op)) return false;
    op.busy = true;
    op.source = dropped ? 'drop' : 'picker';
    show(op, 'Selecting files…', []);
    // Move Escape off xterm synchronously. A later inspection reply must
    // respect any new focus destination the user chose while waiting.
    if (dropped && (document.activeElement === document.body || thread.pane?.contains(document.activeElement))) {
      strip.querySelector('button')?.focus({ preventScroll: true });
    }
    try {
      const paths = dropped || await pick(op.target.worktreePath);
      if (stale(op)) return false;
      if (!paths?.length) { finish(); return false; }
      op.rows = await reviewFiles(paths, op.target.worktreePath, inspect);
      if (stale(op)) return false;
      op.busy = false;
      review(op);
      return true;
    } catch (error) {
      if (!stale(op)) {
        op.busy = false;
        if (error === 'Terminal workspace unavailable') {
          show(op, 'Workspace unavailable. Open a new terminal in this project to select files.', []);
          return false;
        }
        const message = error === 'Project unavailable'
          ? 'Files unavailable. Check project access or open this workspace as a project.'
          : 'Files unavailable';
        show(op, message, [button('Retry', () => choose(op))]);
      }
      return false;
    }
  }
  function menu(op) {
    op.rows = [];
    const controls = [button('Choose files…', () => choose(op))];
    if (!op.provider) controls.push(...providers(op));
    if (op.provider === 'codex') controls.push(
      button('Image paste shortcut', () => {
        if (stale(op)) return;
        dismiss(true);
        notice('In the Codex composer, press Control-V yourself to paste an image. Check the preview.');
      }),
      button('Startup images', () => {
        if (stale(op)) return;
        notice('In a new shell, use codex --image FILE with an initial prompt. Nothing was sent.');
      }),
    );
    if (op.provider) controls.push(button('Change CLI', () => { op.provider = null; menu(op); }));
    show(op, op.provider ? names[op.provider] + ' · ' + (op.provider === 'codex' ? 'check composer' : 'path text only') : 'Attach', controls);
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
  trigger.title = 'Attach project files or choose a CLI';
  const syncName = () => trigger.setAttribute('aria-label', 'Attach to ' + thread.name);
  syncName();
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M21 11 12 20a6 6 0 0 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8L15 5.8"/></svg><span>Attach</span>';
  header.appendChild(trigger);
  strip.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!pending?.committed) dismiss(true);
    }
  });
  const canReview = () => !pending && targetMatches(captureTarget(thread), current());
  // Rebuilding the pane tree detaches focused controls even on unrelated PTY exits.
  function captureFocus() {
    const op = pending;
    const control = document.activeElement;
    if (!active(op) || !strip.contains(control)) return null;
    return () => {
      if (document.activeElement === document.body && active(op) &&
          control.isConnected && strip.contains(control)) {
        control.focus({ preventScroll: true });
      }
    };
  }
  return {
    drop: start, canReview, syncName, captureFocus, dismiss,
    cancelIfStale: () => { if (pending) stale(pending); },
  };
}
