import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const { planInput } = await import(pathToFileURL(resolve(
  'native/desktop/psyche-build-tauri/web/input/providers/copilot/index.mjs',
)).href);

const file = Object.freeze({ id: 'second', kind: 'file' });
const image = Object.freeze({ id: 'first', kind: 'image' });
const reference = Object.freeze({
  version: 1, intent: 'reference', source: 'picker',
  items: Object.freeze([file, { id: 'first', kind: 'file' }]),
  capabilities: Object.freeze(['reference']),
});
const paste = {
  version: 1, intent: 'image', source: 'clipboard',
  items: [image], capabilities: ['native-image-paste'],
};
const unavailable = { status: 'unsupported', code: 'unavailable' };

describe('standalone Copilot CLI input advice', () => {
  it.each(['picker', 'drop'])('preserves explicit %s reference order without composing input', source => {
    expect(planInput({ ...reference, source })).toStrictEqual({
      status: 'planned', effect: 'reference', ids: ['second', 'first'],
    });
  });

  it('allows an explicit image path as text without implying native image paste', () => {
    expect(planInput({ ...reference, items: [image] })).toStrictEqual({
      status: 'planned', effect: 'reference', ids: ['first'],
    });
  });

  it('accepts the host limits inclusively', () => {
    const items = Array.from({ length: 16 }, (_, i) => ({
      ...file, id: String(i).padStart(64, '_'),
    }));
    expect(planInput({ ...reference, items })).toStrictEqual({
      status: 'planned', effect: 'reference', ids: items.map(item => item.id),
    });
  });

  it('requires a verified clipboard image route on each request', () => {
    expect(planInput(paste)).toStrictEqual({
      status: 'planned', effect: 'native-image-paste', ids: ['first'],
    });
    // A model change or reconnect withdraws the previous route.
    expect(planInput({ ...paste, capabilities: ['reference'] })).toStrictEqual(unavailable);
    expect(planInput({ ...paste, capabilities: [] })).toStrictEqual(unavailable);
  });

  it.each([
    { ...reference, source: 'clipboard' },
    { ...reference, capabilities: [] },
    { ...paste, source: 'picker' },
    { ...paste, source: 'drop' },
    { ...paste, items: [image, { ...image, id: 'second' }] },
    { ...paste, intent: 'startup-image', capabilities: ['startup-guidance'] },
    { ...reference, items: [file, image] },
  ])('never converts an unavailable route into text or a partial batch %#', request => {
    expect(planInput(request)).toStrictEqual(unavailable);
  });

  it.each([
    [null, 'shape'],
    [{ ...reference, version: 2 }, 'version'],
    [{ ...reference, source: 'shell' }, 'shape'],
    [{ ...reference, capabilities: 'reference' }, 'shape'],
    [{ ...reference, capabilities: ['reference', null] }, 'shape'],
    [{ ...reference, items: [] }, 'empty'],
    [{ ...reference, items: [file, file] }, 'duplicate'],
    [{ ...reference, items: [{ ...file, id: 'dir/photo.png' }] }, 'shape'],
    [{ ...reference, items: [{ ...file, id: 'a'.repeat(65) }] }, 'shape'],
    [{ ...reference, items: Array.from({ length: 17 }, (_, i) => ({ ...file, id: String(i) })) }, 'shape'],
    [{ ...paste, items: [file] }, 'kind'],
    [{ ...reference, items: [null] }, 'shape'],
    [{ ...reference, items: [{ ...file, id: '' }] }, 'shape'],
    [{ ...reference, items: [{ ...file, id: 'x\r' }] }, 'shape'],
    [{ ...reference, items: [{ ...file, path: 'sample.pdf' }] }, 'shape'],
    [{ ...reference, agent: 'copilot' }, 'shape'],
  ])('rejects invalid v1 input %#', (request, code) => {
    expect(planInput(request)).toStrictEqual({ status: 'invalid', code });
  });
});
