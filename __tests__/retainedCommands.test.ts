import { expect, it } from 'vitest';
import { commandTransactionKey } from '../src/control/journal.js';
import { retainedCommandKind, retainedOutcomeAttestations } from '../src/control/retainedCommands.js';

it('keeps requests with a shared idempotency key distinct during journal interpretation', () => {
  const first = { commandId: 'first', idempotencyKey: 'shared' };
  const second = { commandId: 'second', idempotencyKey: 'shared' };
  const requests = [
    { sequence: 1, kind: 'command.requested', payload: { ...first, kind: 'pane.spawn' } },
    { sequence: 2, kind: 'command.requested', payload: { ...second, kind: 'pane.focus' } },
  ];
  const terminal = { sequence: 3, kind: 'command.succeeded', payload: first };
  expect(retainedCommandKind(requests, terminal)).toBe('pane.spawn');
  expect(retainedCommandKind(requests, { ...terminal, payload: second })).toBe('pane.focus');
  expect(retainedCommandKind(requests, { ...terminal, payload: { commandId: 'first' } })).toBeUndefined();
});

it('retains the last valid attestation even when followed by incomplete or malformed events', () => {
  const kind = 'command.outcome.attested';
  const identity = { commandId: 'first', idempotencyKey: 'shared' };
  const digest = 'b'.repeat(64);
  const found = retainedOutcomeAttestations([
    { sequence: 1, kind, payload: { ...identity, outcomeDigest: 'a'.repeat(64) } },
    { sequence: 2, kind, payload: { ...identity, outcomeDigest: digest } },
    { sequence: 3, kind, payload: { ...identity, outcomeDigest: 'incomplete' } },
    { sequence: 4, kind, payload: { commandId: 'second', outcomeDigest: digest } },
  ]);
  expect([...found]).toEqual([[commandTransactionKey('first', 'shared'), digest]]);
});
