// The order of a project's rows in the sidebar: a list of row keys, top first.
// It is the user's own order, so nothing about a session's state changes it.

const SAFE_ROW_KEY = /^(?:psyche|coven):[A-Za-z0-9._:-]{1,128}$/;
const MAX_ROW_KEYS = 1_000;

export function sanitizeSessionOrder(value) {
  if (!Array.isArray(value)) return [];
  const keys = value.filter((key) => typeof key === 'string' && SAFE_ROW_KEY.test(key));
  return [...new Set(keys)].slice(0, MAX_ROW_KEYS);
}

/**
 * Match a saved order to the sessions that exist. `local` lists the project's
 * panes oldest first, and `coven` its Coven sessions. A new pane goes to the
 * bottom, so the rows already there keep their places. A Coven session goes
 * under the pane that launched it, or to the bottom.
 * Returns the same array when nothing changed.
 */
export function reconcileSessionOrder(order, {
  local = [], coven = [], keepMissingLocal = false, keepMissingCoven = false,
} = {}) {
  const present = new Set([...local.map((session) => session.key), ...coven]);
  const next = order.filter((key) => present.has(key)
    || (key.startsWith('coven:') ? keepMissingCoven : keepMissingLocal));
  const listed = new Set(next);

  for (const { key } of local) {
    if (listed.has(key)) continue;
    next.push(key);
    listed.add(key);
  }
  for (const key of coven) {
    if (listed.has(key)) continue;
    const owner = local.find((session) => session.covenKey === key);
    if (owner) next.splice(next.indexOf(owner.key) + 1, 0, key);
    else next.push(key);
    listed.add(key);
  }

  const unchanged = next.length === order.length
    && next.every((key, index) => key === order[index]);
  return unchanged ? order : next;
}

/** Returns the same array when the move changes nothing. */
export function moveSessionKey(order, key, targetKey, after) {
  if (key === targetKey || !order.includes(key) || !order.includes(targetKey)) return order;
  const next = order.filter((candidate) => candidate !== key);
  next.splice(next.indexOf(targetKey) + (after ? 1 : 0), 0, key);
  return next.every((candidate, index) => candidate === order[index]) ? order : next;
}

/** Rows the order does not list yet come last. */
export function orderSessionRows(rows, order = []) {
  const places = new Map(order.map((key, index) => [key, index]));
  const unlisted = rows.filter((row) => !places.has(row.key));
  const listed = rows
    .filter((row) => places.has(row.key))
    .sort((left, right) => places.get(left.key) - places.get(right.key));
  return [...listed, ...unlisted];
}
