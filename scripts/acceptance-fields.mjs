// Only field shape is shared. Each validator owns its release identity,
// allowed values and the evidence needed for a terminal state.
export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The boolean says whether callers can keep inspecting this object.
// Missing and unexpected fields accumulate in errors in reporting order.
export function exactKeys(value, keys, path, errors) {
  if (!object(value)) {
    errors.push(`${path} must be an object`);
    return false;
  }
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${path} contains unsupported field ${key}`);
  }
  for (const key of keys) {
    if (!(key in value)) errors.push(`${path} is missing ${key}`);
  }
  return true;
}
