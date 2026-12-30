// Bound advisory work too. The host must still enforce file and byte limits.
const MAX_ITEMS = 16;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const invalid = code => ({ status: 'invalid', code });
const unavailable = () => ({ status: 'unsupported', code: 'unavailable' });

function hasFields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

/**
 * Plan only explicit, host-verified routes. A reference is never an automatic
 * Claude @ mention, which can add file contents and ancestor instructions.
 * The host must revalidate the target and selected items before any effect.
 */
export function planInput(request) {
  if (!hasFields(request, ['version', 'intent', 'source', 'items', 'capabilities'])) {
    return invalid('shape');
  }
  const { version, intent, source, items, capabilities } = request;
  if (version !== 1) return invalid('version');
  if (!['reference', 'image', 'startup-image'].includes(intent)
    || !['picker', 'drop', 'clipboard'].includes(source)
    || !Array.isArray(items) || items.length > MAX_ITEMS
    || !Array.isArray(capabilities)) {
    return invalid('shape');
  }
  for (const capability of capabilities) {
    if (typeof capability !== 'string' || !capability.trim()) return invalid('shape');
  }
  if (!items.length) return invalid('empty');

  const ids = new Set();
  const kinds = new Set();
  for (const item of items) {
    if (!hasFields(item, ['id', 'kind']) || typeof item.id !== 'string'
      || !OPAQUE_ID.test(item.id)) return invalid('shape');
    if (ids.has(item.id)) return invalid('duplicate');
    if (item.kind !== 'file' && item.kind !== 'image') return invalid('kind');
    ids.add(item.id);
    kinds.add(item.kind);
  }
  if (kinds.size > 1) return unavailable();
  if (intent !== 'reference' && !kinds.has('image')) return invalid('kind');

  if (intent === 'reference' && source !== 'clipboard' && capabilities.includes('reference')) {
    return { status: 'planned', effect: 'reference', ids: [...ids] };
  }
  // One native paste reads one clipboard. Never synthesize a key or turn
  // picker/drop paths into paste requests, even if the host supports paste.
  if (intent === 'image' && source === 'clipboard' && ids.size === 1
    && capabilities.includes('native-image-paste')) {
    return { status: 'planned', effect: 'native-image-paste', ids: [...ids] };
  }
  return unavailable();
}
