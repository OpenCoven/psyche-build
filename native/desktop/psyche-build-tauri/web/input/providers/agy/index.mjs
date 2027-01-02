// Advisory only. The host verifies the route, project, files and live target.
// A quoted shell path is never evidence of an Antigravity clipboard attachment.
const invalid = code => ({ status: 'invalid', code });
const unavailable = Object.freeze({ status: 'unsupported', code: 'unavailable' });
const token = value => typeof value === 'string' && value.length > 0 && !/[\s/\\\x00-\x1f\x7f-\x9f]/u.test(value);

function hasFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

export function planInput(request) {
  if (!hasFields(request, ['version', 'intent', 'source', 'items', 'capabilities'])) return invalid('shape');
  if (request.version !== 1) return invalid('version');
  const { intent, source, items, capabilities } = request;
  if (!['reference', 'image', 'startup-image'].includes(intent) ||
      !['picker', 'drop', 'clipboard'].includes(source) ||
      !Array.isArray(items) || items.length > 16 || !Array.isArray(capabilities)) return invalid('shape');
  for (const capability of capabilities) {
    if (!token(capability)) return invalid('shape');
  }
  if (!items.length) return invalid('empty');

  const ids = new Set();
  let mixed = false;
  for (const item of items) {
    if (!hasFields(item, ['id', 'kind']) || typeof item.id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(item.id)) return invalid('shape');
    if (ids.has(item.id)) return invalid('duplicate');
    if (item.kind !== 'image' && item.kind !== 'file') return invalid('kind');
    ids.add(item.id);
    mixed ||= item.kind !== items[0].kind;
  }
  if (mixed) return unavailable;
  if (intent !== 'reference' && items[0].kind !== 'image') return invalid('kind');

  if (intent === 'reference' && source !== 'clipboard' && capabilities.includes('reference')) {
    return { status: 'planned', effect: 'reference', ids: [...ids] };
  }
  if (intent === 'image' && source === 'clipboard' && ids.size === 1 &&
      capabilities.includes('native-image-paste')) {
    return { status: 'planned', effect: 'native-image-paste', ids: [...ids] };
  }
  return unavailable;
}
