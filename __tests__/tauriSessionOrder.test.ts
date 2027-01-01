import { describe, expect, it } from 'vitest';
import {
  moveSessionKey,
  orderSessionRows,
  reconcileSessionOrder,
  sanitizeSessionOrder,
} from '../native/desktop/psyche-build-tauri/web/sessions/session-order.mjs';

const local = (id: string, covenSessionId?: string) => ({
  key: `psyche:${id}`,
  covenKey: covenSessionId ? `coven:${covenSessionId}` : null,
});

describe('desktop session order', () => {
  it('adds each new session below the others, which keep their places', () => {
    const first = reconcileSessionOrder([], { local: [local('a'), local('b')] });
    expect(first).toEqual(['psyche:a', 'psyche:b']);
    expect(reconcileSessionOrder(first, { local: [local('a'), local('b'), local('c')] }))
      .toEqual(['psyche:a', 'psyche:b', 'psyche:c']);
    // Also in an order the user made, or one saved with the newest on top.
    expect(reconcileSessionOrder(['psyche:b', 'psyche:a'], { local: [local('a'), local('b'), local('c')] }))
      .toEqual(['psyche:b', 'psyche:a', 'psyche:c']);
  });

  it('shows rows the order does not list yet below the others, oldest first', () => {
    const rows = ['x', 'a', 'y', 'b'].map((key) => ({ key }));
    expect(orderSessionRows(rows, ['b', 'a']).map((row) => row.key)).toEqual(['b', 'a', 'x', 'y']);
  });

  it('returns the same list when nothing changed, so a render does not cause a save', () => {
    const order = ['psyche:b', 'psyche:a'];
    expect(reconcileSessionOrder(order, { local: [local('a'), local('b')] })).toBe(order);
  });

  it('lists a discovered Coven session under the pane that launched it, not above everything', () => {
    expect(reconcileSessionOrder(['psyche:new', 'psyche:agent', 'psyche:old'], {
      local: [local('old'), local('agent', 'run-1'), local('new')],
      coven: ['coven:run-1', 'coven:orphan'],
    })).toEqual(['psyche:new', 'psyche:agent', 'coven:run-1', 'psyche:old', 'coven:orphan']);
  });

  it('forgets closed sessions, but keeps places it cannot check yet', () => {
    const order = ['psyche:gone', 'coven:gone', 'psyche:a'];
    expect(reconcileSessionOrder(order, { local: [local('a')] })).toEqual(['psyche:a']);
    expect(reconcileSessionOrder(order, { local: [local('a')], keepMissingCoven: true }))
      .toEqual(['coven:gone', 'psyche:a']);
    expect(reconcileSessionOrder(order, {
      local: [], keepMissingLocal: true, keepMissingCoven: true,
    })).toBe(order);
  });

  it('moves a session before or after another one', () => {
    const order = ['psyche:a', 'psyche:b', 'psyche:c'];
    expect(moveSessionKey(order, 'psyche:c', 'psyche:a', false))
      .toEqual(['psyche:c', 'psyche:a', 'psyche:b']);
    expect(moveSessionKey(order, 'psyche:a', 'psyche:b', true))
      .toEqual(['psyche:b', 'psyche:a', 'psyche:c']);
  });

  it('leaves the list alone for a move that goes nowhere', () => {
    const order = ['psyche:a', 'psyche:b'];
    expect(moveSessionKey(order, 'psyche:a', 'psyche:a', true)).toBe(order);
    expect(moveSessionKey(order, 'psyche:a', 'psyche:b', false)).toBe(order);
    expect(moveSessionKey(order, 'psyche:missing', 'psyche:b', false)).toBe(order);
    expect(moveSessionKey(order, 'psyche:a', 'psyche:missing', false)).toBe(order);
  });

  it('reads only well-formed keys from a saved workspace', () => {
    expect(sanitizeSessionOrder([
      'psyche:a', 'psyche:a', 'coven:run-1', 'other:x', 'psyche:', 'psyche:<b>', 7, null,
    ])).toEqual(['psyche:a', 'coven:run-1']);
    expect(sanitizeSessionOrder(undefined)).toEqual([]);
    expect(sanitizeSessionOrder('psyche:a')).toEqual([]);
    expect(sanitizeSessionOrder(Array.from({ length: 5000 }, (_, i) => `psyche:${i}`)))
      .toHaveLength(1000);
  });
});
