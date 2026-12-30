import { describe, expect, it } from 'vitest';

const web = new URL('../../../native/desktop/psyche-build-tauri/web/', import.meta.url);
const { planInput } = await import(new URL('input/providers/agy/index.mjs', web).href);
const { agentMark } = await import(new URL('sessions/agent-marks.mjs', web).href);

const file = Object.freeze({ id: 'f', kind: 'file' });
const image = Object.freeze({ id: 'b', kind: 'image' });
const reference = Object.freeze({
  version: 1, intent: 'reference', source: 'picker',
  items: Object.freeze([file]), capabilities: Object.freeze(['reference']),
});
const paste = Object.freeze({
  version: 1, intent: 'image', source: 'clipboard',
  items: Object.freeze([image]), capabilities: Object.freeze(['native-image-paste']),
});
const unavailable = { status: 'unsupported', code: 'unavailable' };

describe('Antigravity CLI manual shell input v1', () => {
  it.each(['picker', 'drop'])('keeps %s references ordered and distinct from pixels', source => {
    const items = Object.freeze([image, { id: 'a', kind: 'image' }]);
    expect(planInput({ ...reference, source, items })).toEqual({
      status: 'planned', effect: 'reference', ids: ['b', 'a'],
    });
    expect(planInput(reference)).toEqual({ status: 'planned', effect: 'reference', ids: ['f'] });
    expect(planInput({ ...paste, source })).toEqual(unavailable);
  });

  it('plans one explicitly verified clipboard image without generating keys', () => {
    expect(planInput(paste)).toEqual({ status: 'planned', effect: 'native-image-paste', ids: ['b'] });
    expect(planInput({ ...paste, items: [image, { ...image, id: 'a' }] })).toEqual(unavailable);
    expect(planInput({ ...reference, source: 'clipboard' })).toEqual(unavailable);
  });

  it('never promotes a mark, model, process or reference into an image capability', () => {
    expect(agentMark('agy').label).toBe('Antigravity');
    expect(agentMark('gemini').label).toBe('Gemini');
    for (const name of ['gemini', 'gemini-3', 'agy', 'antigravity', 'antigravity-cli', 'agy-helper', 'reference']) {
      expect(planInput({ ...paste, capabilities: [name] })).toEqual(unavailable);
    }
    expect(planInput({ ...paste, capabilities: [] })).toEqual(unavailable);
    expect(planInput({ ...reference, capabilities: [] })).toEqual(unavailable);
  });

  it('does not start a provider or partially process a mixed batch', () => {
    expect(planInput({ ...paste, intent: 'startup-image', capabilities: ['startup-guidance'] })).toEqual(unavailable);
    expect(planInput({ ...reference, items: [file, image] })).toEqual(unavailable);
  });

  it('uses the shared opaque id and batch limits without truncation', () => {
    const items = Array.from({ length: 16 }, (_, i) => ({ ...file, id: String(i).padStart(64, '_') }));
    expect(planInput({ ...reference, items })).toEqual({
      status: 'planned', effect: 'reference', ids: items.map(item => item.id),
    });
    expect(planInput({ ...reference, items: [...items, file] })).toEqual({ status: 'invalid', code: 'shape' });
  });

  it.each<[unknown, string]>([
    [null, 'shape'], [{ ...paste, version: 2 }, 'version'],
    [{ ...paste, source: 'unknown' }, 'shape'], [{ ...paste, intent: 'send' }, 'shape'],
    [{ ...paste, capabilities: 'native-image-paste' }, 'shape'],
    [{ ...paste, capabilities: ['Gemini 3'] }, 'shape'],
    [{ ...paste, items: [{ ...image, path: 'x.png' }] }, 'shape'],
    [{ ...paste, agent: 'gemini' }, 'shape'],
    [{ ...paste, capabilities: [null, 'native-image-paste'] }, 'shape'],
    [{ ...paste, items: [] }, 'empty'], [{ ...paste, items: [null] }, 'shape'],
    [{ ...paste, items: [file] }, 'kind'], [{ ...paste, items: [image, image] }, 'duplicate'],
    [{ ...reference, items: [{ ...file, kind: 'directory' }] }, 'kind'],
    ...['', ' ', 'f\r', 'a\u009b', '/x.png', 'x.png', '雪', 'a'.repeat(65), 'a\u202e'].map<[unknown, string]>(id => [{ ...reference, items: [{ ...file, id }] }, 'shape']),
  ])('rejects invalid request %# atomically', (request, code) => {
    expect(planInput(request)).toEqual({ status: 'invalid', code });
  });
});
