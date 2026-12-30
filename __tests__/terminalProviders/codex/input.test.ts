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
  it('bounds ordered paths and rejects unsafe names, duplicates and traversal', () => {
    const paths = ["/project/a b's.png", '/project/雪.txt', '/project/雪.txt', '/projectile/x', '/project/../x', '/project/\n.png', '/project/\u202e.png'];
    const rows = classifyPaths(paths, '/project');
    expect(rows.filter((row: { error?: string }) => !row.error).map((row: { path: string }) => row.path)).toEqual(paths.slice(0, 2));
    expect(classifyPaths(Array(1000).fill(paths[0]), '/project').length).toBeLessThanOrEqual(17);
  });
});
