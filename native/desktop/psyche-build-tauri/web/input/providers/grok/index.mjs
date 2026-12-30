const invalid = code => ({ status: 'invalid', code });
const opaqueId = /^[a-zA-Z0-9_-]{1,64}$/;

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

// Grok Build 2.0.15 can show its login screen in the same foreground process
// as the composer. Neither a name nor a generic clipboard capability verifies
// image input for the current model. Only explicit path references are planned.
export function planInput(request) {
  if (!hasFields(request, ['version', 'source', 'intent', 'items', 'capabilities'])) {
    return invalid('shape');
  }
  if (request.version !== 1) return invalid('version');
  const { source, intent, items, capabilities } = request;
  if (
    !['picker', 'drop', 'clipboard'].includes(source) ||
    !['reference', 'image', 'startup-image'].includes(intent) ||
    !Array.isArray(items) || items.length > 16 ||
    !Array.isArray(capabilities)
  ) return invalid('shape');
  for (const capability of capabilities) {
    if (typeof capability !== 'string' || !capability.trim()) return invalid('shape');
  }
  if (!items.length) return invalid('empty');

  const ids = new Set();
  const kinds = new Set();
  for (const item of items) {
    if (
      !hasFields(item, ['id', 'kind']) ||
      typeof item.id !== 'string' || !opaqueId.test(item.id)
    ) return invalid('shape');
    if (!['image', 'file'].includes(item.kind)) return invalid('kind');
    if (ids.has(item.id)) return invalid('duplicate');
    ids.add(item.id);
    kinds.add(item.kind);
  }
  if (kinds.size === 1 && intent !== 'reference' && kinds.has('file')) return invalid('kind');
  if (
    intent !== 'reference' || source === 'clipboard' ||
    kinds.size !== 1 || !capabilities.includes('reference')
  ) return { status: 'unsupported', code: 'unavailable' };

  return { status: 'planned', effect: 'reference', ids: [...ids] };
}
