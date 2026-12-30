// Plans contain opaque ids only. The terminal owns all input and consent.
const invalid = code => ({ status: 'invalid', code });
const unavailable = () => ({ status: 'unsupported', code: 'unavailable' });

function hasFields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function planInput(request) {
  if (!hasFields(request, ['version', 'intent', 'source', 'items', 'capabilities'])) return invalid('shape');
  if (request.version !== 1) return invalid('version');
  const { intent, source, items, capabilities } = request;
  if (!['picker', 'drop', 'clipboard'].includes(source) ||
      !['reference', 'image', 'startup-image'].includes(intent) ||
      !Array.isArray(items) || !Array.isArray(capabilities) || items.length > 16) return invalid('shape');
  for (const capability of capabilities) {
    if (typeof capability !== 'string' || !capability.trim()) return invalid('shape');
  }
  if (!items.length) return invalid('empty');
  const ids = new Set();
  const kinds = new Set();
  for (const item of items) {
    if (!hasFields(item, ['id', 'kind']) || typeof item.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id)) return invalid('shape');
    if (ids.has(item.id)) return invalid('duplicate');
    if (item.kind !== 'image' && item.kind !== 'file') return invalid('kind');
    ids.add(item.id);
    kinds.add(item.kind);
  }
  if (kinds.size !== 1) return unavailable();
  if (intent !== 'reference' && !kinds.has('image')) return invalid('kind');
  if (intent === 'image' && ids.size !== 1) return unavailable();

  const effect = intent === 'reference' ? 'reference' :
    intent === 'image' ? 'native-image-paste' : 'startup-guidance';
  if (!capabilities.includes(effect) || (source === 'clipboard') !== (intent === 'image')) return unavailable();
  return { status: 'planned', effect, ids: [...ids] };
}
