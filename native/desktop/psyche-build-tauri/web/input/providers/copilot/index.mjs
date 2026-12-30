// Advisory only. The host verifies the current model, file type, target and
// route for this batch. A shell path is never proof of an attached image.
const invalid = code => ({ status: 'invalid', code });
const unavailable = () => ({ status: 'unsupported', code: 'unavailable' });

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field));
}

export function planInput(request) {
  if (!hasFields(request, ['version', 'intent', 'source', 'items', 'capabilities'])) {
    return invalid('shape');
  }
  const { version, intent, source, items, capabilities } = request;
  if (version !== 1) return invalid('version');
  if (!['reference', 'image', 'startup-image'].includes(intent)
    || !['picker', 'drop', 'clipboard'].includes(source)
    || !Array.isArray(items) || !Array.isArray(capabilities)) return invalid('shape');
  for (const capability of capabilities) {
    if (typeof capability !== 'string' || !capability) return invalid('shape');
  }
  if (!items.length) return invalid('empty');

  const ids = new Set();
  const kinds = new Set();
  for (const item of items) {
    if (!hasFields(item, ['id', 'kind']) || typeof item.id !== 'string'
      || !item.id.trim() || /[\x00-\x1f\x7f-\x9f]/.test(item.id)) return invalid('shape');
    if (item.kind !== 'file' && item.kind !== 'image') return invalid('kind');
    if (ids.has(item.id)) return invalid('duplicate');
    ids.add(item.id);
    kinds.add(item.kind);
  }
  if (kinds.size !== 1) return unavailable();
  const reference = intent === 'reference';
  if (!kinds.has(reference ? 'file' : 'image')) return invalid('kind');

  // Copilot owns its interactive clipboard action. Never turn a drop into
  // a synthetic paste, split a batch, or start another CLI session.
  if (reference ? source === 'clipboard'
    : intent !== 'image' || source !== 'clipboard' || ids.size !== 1) return unavailable();
  const effect = reference ? 'reference' : 'native-image-paste';
  if (!capabilities.includes(effect)) return unavailable();
  return { status: 'planned', effect, ids: [...ids] };
}
