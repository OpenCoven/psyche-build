import { isSupportedImagePath } from './terminal-drop.mjs';

export function captureTarget(thread) {
  if (!thread?.id || !thread.projectId || !thread.worktreePath || thread.kind === 'web' ||
      thread.status !== 'running' || !thread.ptyStarted || thread.closing ||
      thread.closeStarted || thread.hidden || !Number.isSafeInteger(thread.ptyGeneration) ||
      thread.ptyGeneration <= 0 || !Number.isSafeInteger(thread.ptyLifecycleToken)) return null;
  const { id, projectId, worktreePath, ptyGeneration, ptyLifecycleToken } = thread;
  return { thread, id, projectId, worktreePath, ptyGeneration, ptyLifecycleToken };
}

export function targetMatches(target, thread) {
  return !!target && target.thread === thread && !!captureTarget(thread) &&
    ['id', 'projectId', 'worktreePath', 'ptyGeneration', 'ptyLifecycleToken']
      .every(key => target[key] === thread[key]);
}

export function classifyPaths(paths, root) {
  const seen = new Set();
  const rows = [];
  for (const path of paths.slice(0, 16)) {
    if (typeof path !== 'string' || path.length > 4096 || new TextEncoder().encode(path).length > 4096 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) {
      rows.push({ name: 'Invalid name', error: 'Unsafe or too long' });
      continue;
    }
    const name = path.split('/').at(-1) || 'Unnamed';
    const relative = path.slice(root.length + 1);
    const error = !path.startsWith(root + '/') || relative.split('/').some(part =>
      !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ? 'Outside project or reserved' :
      seen.has(path) ? 'Duplicate' : null;
    seen.add(path);
    rows.push({ name, path, kind: isSupportedImagePath(path) ? 'image' : 'file', error });
  }
  if (paths.length > 16) rows.push({ name: '+' + (paths.length - 16), error: '16 file limit' });
  return rows;
}

export async function reviewFiles(paths, root, inspect) {
  const rows = classifyPaths(paths, root);
  const candidates = rows.filter(row => !row.error);
  if (!candidates.length) return rows;
  const stamps = await inspect(candidates.map(row => row.path));
  candidates.forEach((row, index) => {
    const stamp = stamps[index];
    if (typeof stamp === 'string' && stamp) row.stamp = stamp;
    else row.error = 'Unavailable, linked, not a file or over 32 MiB';
  });
  return rows;
}

export async function verifyFiles(rows, inspect) {
  const chosen = rows.filter(row => !row.error);
  if (!chosen.length) return false;
  const stamps = await inspect(chosen.map(row => row.path));
  return stamps.length === chosen.length &&
    chosen.every((row, i) => !!row.stamp && row.stamp === stamps[i]);
}

// One native gesture can span several asynchronous webview callbacks.
export function createDragGuard() {
  let origin = null;
  let scale;
  let cancelled = true;
  return (type, thread, factor) => {
    if (type === 'enter' || type === 'leave') {
      origin = null;
      scale = factor;
      cancelled = type === 'leave';
    }
    if (type === 'leave') return true;
    if (scale !== undefined && scale !== factor) cancelled = true;
    if (origin && thread && !targetMatches(origin, thread)) cancelled = true;
    if (!origin && thread) {
      origin = captureTarget(thread);
      if (!origin) cancelled = true;
    }
    const allowed = !cancelled;
    if (type === 'drop') {
      origin = null;
      scale = undefined;
      cancelled = true;
    }
    return allowed;
  };
}
