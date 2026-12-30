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
    if (typeof path !== 'string' || path.length > 4096 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) {
      rows.push({ name: 'Invalid name', error: 'Unsafe or too long' });
      continue;
    }
    const name = path.split('/').at(-1) || 'Unnamed';
    const relative = path.slice(root.length + 1);
    const error = !path.startsWith(root + '/') || relative.split('/').some(part =>
      !part || part === '.' || part === '..' || part === '.git') ? 'Outside project or reserved' :
      seen.has(path) ? 'Duplicate' : null;
    seen.add(path);
    rows.push({ name, path, kind: isSupportedImagePath(path) ? 'image' : 'file', error });
  }
  if (paths.length > 16) rows.push({ name: '+' + (paths.length - 16), error: '16 file limit' });
  return rows;
}
