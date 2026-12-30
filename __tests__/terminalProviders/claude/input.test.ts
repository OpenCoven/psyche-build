import { describe, expect, it } from 'vitest';
import { planInput } from '../../../native/desktop/psyche-build-tauri/web/input/providers/claude/index.mjs';

const file = Object.freeze({ id: 'second', kind: 'file' });
const image = Object.freeze({ id: 'first', kind: 'image' });
const reference = Object.freeze({
  version: 1,
  source: 'picker',
  intent: 'reference',
  items: Object.freeze([file, { id: 'first', kind: 'file' }]),
  capabilities: Object.freeze(['reference']),
});
const paste = {
  version: 1,
  source: 'clipboard',
  intent: 'image',
  items: [image],
  capabilities: ['native-image-paste'],
};
const unavailable = { status: 'unsupported', code: 'unavailable' };

describe('Claude Code context input v1', () => {
  it.each(['picker', 'drop'])('preserves %s order without adding @ mentions or Enter', source => {
    expect(planInput({ ...reference, source })).toStrictEqual({
      status: 'planned', effect: 'reference', ids: ['second', 'first'],
    });
  });

  it('keeps an explicitly chosen image path distinct from a paste', () => {
    expect(planInput({ ...reference, items: [image] })).toStrictEqual({
      status: 'planned', effect: 'reference', ids: ['first'],
    });
  });

  it('plans one explicit clipboard image per gesture without retaining previous IDs', () => {
    for (const id of ['first', 'next', 'first']) {
      expect(planInput({ ...paste, items: [{ ...image, id }] })).toStrictEqual({
        status: 'planned', effect: 'native-image-paste', ids: [id],
      });
    }
  });

  it.each([
    { ...paste, capabilities: [] },
    { ...paste, capabilities: ['reference'] },
    { ...paste, source: 'picker' },
    { ...paste, source: 'drop' },
    { ...paste, items: [image, { ...image, id: 'next' }] },
    { ...paste, items: [image, file] },
    { ...paste, intent: 'startup-image', capabilities: ['startup-guidance'] },
    { ...reference, items: [file, image] },
    { ...reference, capabilities: [] },
    { ...reference, source: 'clipboard' },
  ])('declines unsupported routes without partial plans or text fallback %#', request => {
    expect(planInput(request)).toStrictEqual(unavailable);
  });

  it.each([
    [null, 'shape'],
    [{ ...paste, version: 2 }, 'version'],
    [{ ...paste, source: 'title' }, 'shape'],
    [{ ...paste, intent: 'submit' }, 'shape'],
    [{ ...paste, items: [] }, 'empty'],
    [{ ...paste, items: [image, { ...image }] }, 'duplicate'],
    [{ ...paste, items: [file] }, 'kind'],
    [{ ...paste, items: [{ ...image, kind: 'directory' }] }, 'kind'],
    [{ ...paste, items: [null] }, 'shape'],
    [{ ...paste, items: [{ ...image, id: '' }] }, 'shape'],
    [{ ...paste, items: [{ ...image, id: 'a\rb' }] }, 'shape'],
    [{ ...paste, items: [{ ...image, path: 'private.png' }] }, 'shape'],
    [{ ...paste, capabilities: 'native-image-paste' }, 'shape'],
    [{ ...paste, capabilities: [true] }, 'shape'],
    [{ ...paste, process: 'claude' }, 'shape'],
    [{ ...paste, ready: true }, 'shape'],
  ] as const)('rejects malformed or ambiguous input %#', (request, code) => {
    expect(planInput(request)).toStrictEqual({ status: 'invalid', code });
  });
});

describe('Claude input identifiers', () => {
  it.each(['../nested/a.png', 'dir\\file', '@file', 'a b', 'a'.repeat(65), 'a\u2028b'])(
    'keeps path, mention and unbounded text out of plan IDs %#',
    id => {
      expect(planInput({ ...paste, items: [{ ...image, id }] })).toStrictEqual({
        status: 'invalid', code: 'shape',
      });
    },
  );

  it('does not inspect or partially plan an oversized selection', () => {
    const items = Array.from({ length: 17 }, (_, i) => ({ ...file, id: String(i) }));
    expect(planInput({ ...reference, items: items.slice(0, 16) })).toStrictEqual({
      status: 'planned', effect: 'reference', ids: items.slice(0, 16).map(item => item.id),
    });
    expect(planInput({ ...reference, items })).toStrictEqual({ status: 'invalid', code: 'shape' });
  });
});
