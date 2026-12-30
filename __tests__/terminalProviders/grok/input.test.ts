import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const inputRoot = join(process.cwd(), 'native/desktop/psyche-build-tauri/web/input');
const { planInput } = await import(pathToFileURL(join(inputRoot, 'providers/grok/index.mjs')).href);
const { buildImageDropInsertion } = await import(pathToFileURL(join(inputRoot, 'terminal-drop.mjs')).href);

const file = Object.freeze({ id: 'b', kind: 'file' });
const image = Object.freeze({ id: 'a', kind: 'image' });
const request = Object.freeze({
  version: 1,
  source: 'picker',
  intent: 'reference',
  items: Object.freeze([file]),
  capabilities: Object.freeze(['reference']),
});
const unavailable = { status: 'unsupported', code: 'unavailable' };

describe('Grok Build 2.0.15 local input boundary', () => {
  it.each(['picker', 'drop'])('plans only ordered opaque references from %s', source => {
    const items = Object.freeze([file, { id: 'a', kind: 'file' }]);
    const batch = Object.freeze({ ...request, source, items });
    const result = { status: 'planned', effect: 'reference', ids: ['b', 'a'] };
    expect(planInput(batch)).toStrictEqual(result);
    expect(planInput(batch)).toStrictEqual(result);
    expect(planInput({ ...batch, capabilities: [] })).toStrictEqual(unavailable);
    expect(planInput({ ...batch, items: [image] })).toStrictEqual({ ...result, ids: ['a'] });
  });

  it.each(['picker', 'drop', 'clipboard'])('does not infer image support from %s', source => {
    for (const intent of ['image', 'startup-image']) {
      for (const capabilities of [[], ['reference', 'native-image-paste', 'startup-guidance']]) {
        expect(planInput({ ...request, intent, source, capabilities, items: [image] }))
          .toStrictEqual(unavailable);
      }
    }
  });

  it('cannot turn clipboard data, mixed selections or a process label into a route', () => {
    expect(planInput({ ...request, source: 'clipboard' })).toStrictEqual(unavailable);
    expect(planInput({ ...request, items: [file, image] })).toStrictEqual(unavailable);
    for (const name of ['grok', 'agent-host-2.0.15-macos-aarch64', 'grok -p', 'grok acp']) {
      expect(planInput({ ...request, capabilities: [name] })).toStrictEqual(unavailable);
    }
  });

  it.each([
    [null, 'shape'],
    [{ ...request, items: Array.from({ length: 17 }, (_, i) => ({ ...file, id: String(i) })) }, 'shape'],
    [{ ...request, items: [{ ...file, id: 'a'.repeat(65) }] }, 'shape'],
    [{ ...request, items: [{ ...file, id: 'a/b' }] }, 'shape'],
    [{ ...request, items: [{ ...file, id: 'a\r' }] }, 'shape'],
    [{ ...request, items: [Object.assign(Object.create(file), { x: 1, y: 2 })] }, 'shape'],
    [{ ...request, version: '1' }, 'version'],
    [{ ...request, intent: 'send' }, 'shape'],
    [{ ...request, source: 'shell' }, 'shape'],
    [{ ...request, capabilities: 'reference' }, 'shape'],
    [{ ...request, capabilities: ['reference', null] }, 'shape'],
    [{ ...request, items: [] }, 'empty'],
    [{ ...request, items: [file, file] }, 'duplicate'],
    [{ ...request, items: [null] }, 'shape'],
    [{ ...request, items: [{ ...file, id: '' }] }, 'shape'],
    [{ ...request, items: [{ ...file, path: 'private' }] }, 'shape'],
    [{ ...request, items: [{ ...file, kind: 'directory' }] }, 'kind'],
    [{ ...request, intent: 'image' }, 'kind'],
  ])('rejects invalid request %# without a partial effect', (value, code) => {
    expect(planInput(value)).toStrictEqual({ status: 'invalid', code });
  });

  it('keeps legacy drop output literal without adding Grok completion or submit keys', () => {
    const path = "nested/雪 (test)/O'Brien @1.png";
    const rejected = ['notes.pdf', 'code.ts', 'bad\n.png', 'bad\x1b.png', 'bad\x9b.png'];
    const result = buildImageDropInsertion([path, ...rejected, 'two.jpg']);
    expect(result.accepted).toEqual([path, 'two.jpg']);
    expect(result.skipped).toEqual(rejected);
    expect(result.text).toBe("'nested/雪 (test)/O'\\''Brien @1.png' 'two.jpg'");
  });
});
