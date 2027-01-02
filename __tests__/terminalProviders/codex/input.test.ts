import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const base = resolve('native/desktop/psyche-build-tauri/web/input');
const { planInput } = await import(pathToFileURL(resolve(base, 'providers/codex/index.mjs')).href);
const { captureTarget, targetMatches, classifyPaths } = await import(pathToFileURL(resolve(base, 'attachments.mjs')).href);

describe('Codex explicit intents', () => {
  const request = { version: 1, source: 'picker', intent: 'reference', capabilities: ['reference'], items: [{ id: 'one', kind: 'file' }] };
  it('requests only the selected effect and ordered ids', () => {
    expect(planInput(request)).toEqual({ status: 'planned', effect: 'reference', ids: ['one'] });
    expect(planInput({ ...request, capabilities: [] }).status).toBe('unsupported');
    expect(planInput({ ...request, items: [...request.items, ...request.items] }).code).toBe('duplicate');
    expect(planInput({ ...request, version: 2 }).code).toBe('version');
    expect(planInput({ ...request, items: [] }).code).toBe('empty');
    expect(planInput({ ...request, intent: 'image' }).code).toBe('kind');
  });
  it('never converts an image request to a reference', () => {
    const image = { ...request, intent: 'image', items: [{ id: 'b', kind: 'image' }] };
    expect(planInput(image).status).toBe('unsupported');
    expect(planInput({ ...image, source: 'clipboard', capabilities: ['native-image-paste'] }).effect).toBe('native-image-paste');
    expect(planInput({ ...image, intent: 'startup-image', capabilities: ['startup-guidance'] }).effect).toBe('startup-guidance');
  });
});
describe('attachment ownership', () => {
  const thread = { id: 'a', projectId: 'p', worktreePath: '/project', ptyGeneration: 1, ptyLifecycleToken: 2, status: 'running', ptyStarted: true };
  it('rejects replacements, unknown generations, scope changes and reconnects', () => {
    const live = { ...thread };
    const target = captureTarget(live);
    expect(targetMatches(target, live)).toBe(true);
    expect(targetMatches(target, { ...live })).toBe(false);
    for (const change of [{ projectId: 'other' }, { worktreePath: '/else' }, { ptyGeneration: 2 }, { ptyLifecycleToken: 3 }, { closing: true }, { hidden: true }]) {
      expect(targetMatches(target, Object.assign(live, thread, change))).toBe(false);
    }
    expect(captureTarget({ ...thread, ptyGeneration: null })).toBeNull();
  });
  it('reserves Git metadata components regardless of case while allowing similar names', () => {
    const paths = ['/p/.GiT/config', '/p/sub/.GIT', '/p/.github/readme', '/p/.gitignore'];
    const rows = classifyPaths(paths, '/p');
    expect(rows.map((row: { error: string | null }) => row.error)).toEqual([
      'Outside project or reserved', 'Outside project or reserved', null, null,
    ]);
  });
  it('bounds ordered paths and rejects unsafe names, duplicates and traversal', () => {
    const paths = ["/project/a b's.png", '/project/雪.txt', '/project/雪.txt', '/projectile/x', '/project/../x', '/project/\n.png', '/project/\u202e.png'];
    const rows = classifyPaths(paths, '/project');
    expect(rows.filter((row: { error?: string }) => !row.error).map((row: { path: string }) => row.path)).toEqual(paths.slice(0, 2));
    expect(classifyPaths(Array(1000).fill(paths[0]), '/project').length).toBeLessThanOrEqual(17);
  });
});

describe('reviewed attachments', () => {
  it('keeps valid files when a sibling exceeds the native UTF-8 path limit', async () => {
    const { reviewFiles } = await import(pathToFileURL(resolve(base, 'attachments.mjs')).href);
    const paths = ['/p/a', '/p/' + '雪'.repeat(1400)];
    const rows = await reviewFiles(paths, '/p', async (batch: string[]) => {
      expect(batch).toEqual(['/p/a']);
      return ['stamp'];
    });
    expect(rows[0].stamp).toBe('stamp');
    expect(rows[1].error).toBe('Unsafe or too long');
  });

  it('rejects a changed selection and never retries an uncertain dispatch', async () => {
    const { reviewFiles, verifyFiles } = await import(pathToFileURL(resolve(base, 'attachments.mjs')).href);
    const rows = await reviewFiles(['/p/a.png', '/p/b.txt', '/p/b.txt'], '/p', async () => ['1', '2']);
    expect(rows.map((r: { error: string }) => r.error)).toEqual([null, null, 'Duplicate']);
    expect(await verifyFiles(rows, async () => ['1', '3'])).toBe(false);
    expect(await verifyFiles(rows, async () => ['1', '2'])).toBe(true);
    expect(await verifyFiles(rows, async () => [])).toBe(false);
  });
});

it('rejects target changes between Finder hover and drop, then accepts a fresh gesture', async () => {
  const { createDragGuard } = await import(pathToFileURL(resolve(base, 'attachments.mjs')).href);
  const guard = createDragGuard();
  const thread = { id: 'a', projectId: 'p', worktreePath: '/p', ptyGeneration: 1, ptyLifecycleToken: 0, ptyStarted: true, status: 'running' };
  expect(guard('enter', thread, 2)).toBe(true);
  expect(guard('leave', null, 2)).toBe(true);
  expect(guard('drop', thread, 2)).toBe(false);
  expect(guard('over', thread, 2)).toBe(false);
  expect(guard('enter', thread, 2)).toBe(true);
  thread.ptyGeneration++;
  expect(guard('over', thread, 2)).toBe(false);
  expect(guard('drop', thread, 2)).toBe(false);
  expect(guard('enter', thread, 2)).toBe(true);
  expect(guard('drop', thread, 1)).toBe(false);
  expect(guard('enter', null, 1)).toBe(true);
  expect(guard('over', thread, 1)).toBe(true);
  expect(guard('drop', { ...thread, projectId: 'other' }, 1)).toBe(false);
  expect(guard('enter', thread, 1)).toBe(true);
  expect(guard('drop', thread, 1)).toBe(true);
  expect(guard('drop', thread, 1)).toBe(false);
});
