// Plans contain opaque ids only. The terminal owns all input and consent.
export function planInput(request) {
  const invalid = code => ({ status: 'invalid', code });
  if (request?.version !== 1) return invalid('version');
  const { intent, source, items, capabilities } = request;
  if (!['picker', 'drop', 'clipboard'].includes(source) ||
      !['reference', 'image', 'startup-image'].includes(intent) ||
      !Array.isArray(items) || !Array.isArray(capabilities) || items.length > 16) return invalid('shape');
  if (!items.length) return invalid('empty');
  const ids = new Set();
  for (const item of items) {
    if (typeof item?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id)) return invalid('shape');
    if (ids.has(item.id)) return invalid('duplicate');
    if (item.kind !== 'image' && (intent !== 'reference' || item.kind !== 'file')) return invalid('kind');
    ids.add(item.id);
  }
  const effect = intent === 'reference' ? 'reference' :
    intent === 'image' ? 'native-image-paste' : 'startup-guidance';
  if (!capabilities.includes(effect) || (source === 'clipboard') !== (intent === 'image')) {
    return { status: 'unsupported', code: 'unavailable' };
  }
  return { status: 'planned', effect, ids: [...ids] };
}
