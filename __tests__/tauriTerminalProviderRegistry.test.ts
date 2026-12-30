import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
const { planProviderInput } = await import(pathToFileURL(resolve(
  'native/desktop/psyche-build-tauri/web/input/provider-registry.mjs',
)).href);
const request = { version: 1, intent: 'reference', source: 'picker', items: [{ id: 'a', kind: 'file' }], capabilities: ['reference'] };
it.each(['codex', 'claude', 'agy', 'copilot', 'grok'])('isolates %s intents', key => {
  expect(planProviderInput(key, request)).toEqual({ status: 'planned', effect: 'reference', ids: ['a'] });
  expect(planProviderInput(key, { ...request, capabilities: [] }).status).toBe('unsupported');
  expect(planProviderInput(key, { ...request, items: [...request.items, ...request.items] }).status).toBe('invalid');
});
it.each(['', 'shell', 'toString', '__proto__'])('leaves %s to the ordinary shell', key => {
  expect(planProviderInput(key, request).status).toBe('unsupported');
});

const images = [{ id: 'b', kind: 'image' }, { id: 'c', kind: 'image' }];
it.each(['codex', 'claude', 'agy', 'copilot', 'grok'])('rejects non-opaque or malformed %s requests', key => {
  for (const extra of [
    { path: 'unexpected' },
    { items: [{ ...request.items[0], path: 'unexpected' }] },
    { capabilities: ['reference', false] },
    { capabilities: ['reference', ''] },
  ]) {
    expect(planProviderInput(key, { ...request, ...extra })).toEqual({ status: 'invalid', code: 'shape' });
  }
});

it.each(['codex', 'claude', 'agy', 'copilot', 'grok'])('declines ambiguous %s batches', key => {
  const unavailable = { status: 'unsupported', code: 'unavailable' };
  expect(planProviderInput(key, { ...request, items: [...request.items, images[0]] })).toEqual(unavailable);
  expect(planProviderInput(key, {
    ...request, intent: 'image', source: 'clipboard', items: images, capabilities: ['native-image-paste'],
  })).toEqual(unavailable);
});

it('retains ordered Codex startup guidance without turning a batch into clipboard input', () => {
  expect(planProviderInput('codex', {
    ...request, intent: 'startup-image', items: images, capabilities: ['startup-guidance'],
  })).toEqual({ status: 'planned', effect: 'startup-guidance', ids: ['b', 'c'] });
});
