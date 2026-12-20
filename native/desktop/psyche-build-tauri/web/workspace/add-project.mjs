// Adding a project: copy one from GitHub, or open a folder on this computer.
//
// The page says what the person asked for. The native side owns the folder
// dialogs and only acts on what was picked in them, so nothing here can write
// to or open a folder by itself.

const OWNER = /^[a-z0-9_][a-z0-9_-]{0,38}$/i;
const NAME = /^[a-z0-9._-]{1,100}$/i;
const GITHUB = /^(?:(?:https?|git|ssh):\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com[:/]+/i;

/**
 * Read a repository out of whatever was pasted: `org/repo`, the address of any
 * page in the repository, either clone address, or a whole clone command.
 */
export function parseRepository(text) {
  let value = String(text ?? '').trim();
  const command = /^(?:git|gh\s+repo)\s+clone\s+/i.exec(value);
  if (command) value = value.slice(command[0].length).split(/\s/)[0];
  value = value.replace(/^["'<]+|["'>]+$/g, '');
  if (!value || /\s/.test(value)) return null;

  const path = value.replace(GITHUB, '');
  const linked = path !== value;
  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean);
  if (parts.length < 2 || (!linked && parts.length > 2)) return null;
  const owner = parts[0];
  const name = parts[1].replace(/\.git$/i, '');
  if (!OWNER.test(owner) || !NAME.test(name) || /^\.{1,2}$|\.git$/i.test(name)) return null;
  return { owner, name, ssh: linked && /^(?:ssh:\/\/)?git@/i.test(value) };
}

/** A path typed or pasted into the same field opens the folder dialog there. */
export function looksLikePath(text) {
  return /^(?:~(?:[\\/]|$)|\.{0,2}\/|[a-z]:[\\/])/i.test(String(text ?? '').trim());
}

export function folderName(path) {
  return String(path).split(/[\\/]/).filter(Boolean).pop() || String(path);
}

/** Shorten a path the way a terminal does, so it stays readable. */
export function displayPath(path, home) {
  const value = String(path ?? '');
  if (!home || (value !== home && !value.startsWith(`${home}/`))) return value;
  return `~${value.slice(home.length)}`;
}

const NOT_A_REPOSITORY = 'That doesn’t look like a GitHub project. Try org/repo, or paste its web address.';

/**
 * @param elements the dialog and the parts of it that change
 * @param actions  openFolder(path), setUpGit(root), pickLocation(),
 *                 clone(repository), cancelClone(), admit(root), blocked(),
 *                 notify(text), display(path)
 */
export function createAddProjectController({ elements: e, actions, onVisibilityChange = () => {} }) {
  let step = 'start';
  // While a folder dialog is up or Git is working, this one stays open to take
  // the answer.
  let busy = false;
  let pending = null;

  function setStep(next) {
    step = next;
    e.dialog.dataset.step = next;
    e.start.hidden = next !== 'start';
    e.cloning.hidden = next !== 'cloning';
    e.git.hidden = next !== 'git';
    e.close.hidden = next === 'cloning';
  }

  function setBusy(next) {
    busy = next;
    for (const control of [e.source, e.submit, e.folder, e.gitConfirm, e.gitBack, e.close]) {
      control.disabled = next;
    }
  }

  function setError(message) {
    e.error.textContent = message || '';
    e.error.hidden = !message;
    e.source.setAttribute('aria-invalid', String(Boolean(message)));
  }

  function syncSource() {
    const text = e.source.value;
    setError('');
    e.submit.hidden = !text.trim();
    e.submit.textContent = looksLikePath(text) ? 'Find folder…' : 'Choose location…';
  }

  function showStart(message) {
    setStep('start');
    syncSource();
    setError(message);
    e.source.focus();
  }

  function failure(error) {
    return String(error?.message ?? error).replace(/^Error:\s*/, '');
  }

  /** Wait for `work`, then do what it answers with. A failure goes back to the start. */
  async function attempt(work) {
    if (busy) return;
    setBusy(true);
    let next;
    try {
      next = await work();
    } catch (error) {
      next = () => showStart(failure(error));
    }
    setBusy(false);
    await next();
  }

  async function finish(root, message) {
    // The project may need to ask about an unsaved file, so make way first.
    close();
    const project = await actions.admit(root);
    if (project && message) actions.notify(message);
  }

  function chooseFolder(path) {
    return attempt(async () => {
      const selection = await actions.openFolder(path);
      if (!selection) return () => e.source.focus();
      if (!selection.needsGit) return () => finish(selection.root);
      return () => askForGit(selection);
    });
  }

  function askForGit(selection) {
    const name = folderName(selection.root);
    pending = selection;
    setError('');
    setStep('git');
    e.gitTitle.textContent = selection.holdsProjects
      ? `“${name}” holds other projects`
      : `Set up Git in “${name}”?`;
    e.gitText.textContent = selection.holdsProjects
      ? 'You probably want one of the folders inside it. If this is one project, you can set up Git here.'
      : 'Projects use Git to keep track of changes. Your files stay exactly as they are.';
    e.gitBack.textContent = selection.holdsProjects ? 'Choose another folder…' : 'Back';
    e.gitConfirm.textContent = selection.holdsProjects ? 'Set up Git here' : 'Set up Git';
    // Return should do the likely thing, which is different for each.
    const likely = selection.holdsProjects ? e.gitBack : e.gitConfirm;
    e.gitBack.classList.toggle('primary', likely === e.gitBack);
    e.gitConfirm.classList.toggle('primary', likely === e.gitConfirm);
    likely.focus();
  }

  function setUpGit() {
    const selection = pending;
    if (!selection) return undefined;
    return attempt(async () => {
      const root = await actions.setUpGit(selection.root);
      return () => finish(root, `Git is set up in ${folderName(root)}`);
    });
  }

  function leaveGit() {
    const selection = pending;
    pending = null;
    showStart('');
    return selection?.holdsProjects ? chooseFolder(selection.root) : undefined;
  }

  function copy(repository) {
    const label = `${repository.owner}/${repository.name}`;
    return attempt(async () => {
      const location = await actions.pickLocation();
      if (!location) return () => e.source.focus();
      e.cloningName.textContent = label;
      e.cloningPath.textContent = actions.display(`${location.replace(/\/$/, '')}/${repository.name}`);
      e.progress.removeAttribute('value');
      e.cancel.disabled = false;
      setStep('cloning');
      e.cancel.focus();
      const result = await actions.clone(repository);
      if (result.status === 'cancelled') return () => showStart('');
      return () => finish(
        result.root,
        result.status === 'existing'
          ? `${label} was already there, so it’s open now`
          : `${label} is ready`,
      );
    });
  }

  function submit() {
    const text = e.source.value;
    if (!text.trim()) { e.source.focus(); return undefined; }
    if (looksLikePath(text)) return chooseFolder(text.trim());
    const repository = parseRepository(text);
    if (!repository) { setError(NOT_A_REPOSITORY); e.source.focus(); return undefined; }
    return copy(repository);
  }

  function cancelCopy() {
    e.cancel.disabled = true;
    return actions.cancelClone();
  }

  function open(source = '') {
    if (e.dialog.open) return;
    pending = null;
    e.source.value = source;
    e.dialog.showModal();
    const blocked = actions.blocked();
    setBusy(Boolean(blocked));
    e.close.disabled = false;
    showStart(blocked);
    if (blocked) e.close.focus();
    onVisibilityChange();
  }

  function close() {
    if (e.dialog.open) e.dialog.close();
  }

  function dismiss() {
    if (!e.close.disabled) close();
  }

  e.dialog.addEventListener('close', onVisibilityChange);
  e.dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  e.dialog.addEventListener('pointerdown', (event) => {
    if (event.target === e.dialog) dismiss();
  });
  e.dialog.addEventListener('keydown', (event) => {
    // Nothing typed here is for the window behind it.
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
      return;
    }
    const command = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
    if (command && event.key.toLowerCase() === 'o' && step === 'start') {
      event.preventDefault();
      chooseFolder();
    }
  });
  e.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (step === 'start') submit();
  });
  e.source.addEventListener('input', syncSource);
  e.folder.addEventListener('click', () => chooseFolder());
  e.close.addEventListener('click', dismiss);
  e.gitConfirm.addEventListener('click', setUpGit);
  e.gitBack.addEventListener('click', leaveGit);
  e.cancel.addEventListener('click', cancelCopy);

  return {
    open,
    isOpen: () => Boolean(e.dialog.open),
    progress(percent) {
      if (step === 'cloning') e.progress.value = percent;
    },
  };
}
