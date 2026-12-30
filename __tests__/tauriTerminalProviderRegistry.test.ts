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
