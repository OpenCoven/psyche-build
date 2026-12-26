import { COMMAND_OUTCOME_ATTESTED_KIND, commandTransactionKey } from './journal.js';
import type { RuntimeEvent } from './runtime.js';
import type { ControlCommand } from './types.js';

// These indexes only interpret retained events. The runtime decides whether an
// outcome can be recovered and verifies it before recording an attestation.
// Match both identifiers, since multiple requests can share an idempotency key.
export function isSha256Digest(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}

export function stringPayload(event: RuntimeEvent, key: string): string | undefined {
  const value = event.payload[key];
  return typeof value === 'string' ? value : undefined;
}

export function retainedCommandKinds(events: readonly RuntimeEvent[]): Map<string, ControlCommand['kind'] | string> {
  const kinds = new Map<string, ControlCommand['kind'] | string>();
  for (const event of events) {
    if (event.kind !== 'command.requested') continue;
    const commandId = stringPayload(event, 'commandId');
    const idempotencyKey = stringPayload(event, 'idempotencyKey');
    const kind = stringPayload(event, 'kind');
    if (!commandId || !idempotencyKey || !kind) continue;
    kinds.set(commandTransactionKey(commandId, idempotencyKey), kind);
  }
  return kinds;
}

export function retainedOutcomeAttestations(events: readonly RuntimeEvent[]): Map<string, string> {
  const attestations = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== COMMAND_OUTCOME_ATTESTED_KIND) continue;
    const transactionKey = transactionKeyForTerminalEvent(event);
    const digest = event.payload.outcomeDigest;
    if (!transactionKey || typeof digest !== 'string' || !isSha256Digest(digest)) continue;
    attestations.set(transactionKey, digest);
  }
  return attestations;
}

export function transactionKeyForTerminalEvent(event: RuntimeEvent): string | undefined {
  const commandId = stringPayload(event, 'commandId');
  const idempotencyKey = stringPayload(event, 'idempotencyKey');
  return commandId && idempotencyKey ? commandTransactionKey(commandId, idempotencyKey) : undefined;
}

export function retainedCommandKind(
  events: readonly RuntimeEvent[],
  terminalEvent: RuntimeEvent,
): ControlCommand['kind'] | string | undefined {
  const commandId = stringPayload(terminalEvent, 'commandId');
  const idempotencyKey = stringPayload(terminalEvent, 'idempotencyKey');
  if (!commandId || !idempotencyKey) return undefined;
  return retainedCommandKinds(events).get(commandTransactionKey(commandId, idempotencyKey));
}
