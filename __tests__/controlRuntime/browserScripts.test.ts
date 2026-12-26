import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlCommand } from '../../src/control/types.js';
import {
  handlers,
  command,
  submit,
  createBrowserActionHarness,
  browserScriptCommand,
  resetHandlers,
} from './fixtures.js';

describe('ControlRuntime', () => {
  beforeEach(resetHandlers);
  it.each([
    ['failed', false, 'backend_unavailable'],
    ['unknown', true, 'effect_unknown'],
  ] as const)('finalizes approved original action after %s backend result', async (state, ambiguous, expectedCode) => {
    const harness = await createBrowserActionHarness({
      actOnBrowser: vi.fn(async () => {
        throw Object.assign(new Error('sensitive backend detail'), { code: 'backend_unavailable', ambiguous });
      }),
    });
    const action = command({ id: `final-${state}`, idempotencyKey: `final-${state}`,
      kind: 'browser.action', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
        action: { kind: 'permission_response', permission: 'camera', origin: 'https://example.test', decision: 'allow' },
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.action' }>;
    const requested = await harness.runtime.submit(action);
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    await submit(harness.runtime, command({ id: `resolve-${state}`, idempotencyKey: `resolve-${state}`,
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } }));
    await expect(harness.runtime.submit(action)).resolves.toMatchObject({
      status: state, code: expectedCode,
    });
    expect(harness.journal.read().filter((event) => event.payload.commandId === action.id).at(-1))
      .toMatchObject({ kind: ambiguous ? 'command.unknown' : 'command.failed' });
    expect(JSON.stringify(harness.journal.read())).not.toContain('sensitive backend detail');
  });

  it('finalizes denied original action identity', async () => {
    const harness = await createBrowserActionHarness();
    const action = command({ id: 'denied-original', idempotencyKey: 'denied-original',
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source: 'return deniedSecret',
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    const requested = await harness.runtime.submit(action);
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    await submit(harness.runtime, command({ id: 'deny-original', idempotencyKey: 'deny-original',
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'deny' } }));
    await expect(harness.runtime.submit(action)).resolves.toMatchObject({
      status: 'failed', code: 'approval_denied',
    });
    expect(JSON.stringify(harness.journal.read())).not.toContain('deniedSecret');
  });

  it('rejects oversized browser scripts before approval or effect dispatch', async () => {
    const harness = await createBrowserActionHarness();
    const action = command({ id: 'oversized-script', idempotencyKey: 'oversized-script',
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source: 'x'.repeat(64 * 1024 + 1),
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;

    await expect(harness.runtime.submit(action)).resolves.toMatchObject({
      status: 'failed', code: 'script_source_too_large',
    });
    expect(harness.runtime.snapshot().approvals).toHaveLength(0);
    expect(handlers.runBrowserScript).not.toHaveBeenCalled();
    expect(JSON.stringify(harness.runtime.snapshot())).not.toContain('x'.repeat(1_024));
  });

  it('binds each browser script approval to its source digest and stores only bounded metadata', async () => {
    handlers.runBrowserScript = vi.fn(async () => ({
      value: { secretResult: 'returned-only-to-caller' }, resultBytes: 42, durationMs: 7,
    }));
    const harness = await createBrowserActionHarness();
    const makeAction = (id: string, source: string) => command({ id, idempotencyKey: id,
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source,
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    const first = makeAction('script-one', 'return firstSecret;');
    const second = makeAction('script-two', 'return secondSecret;');
    const requested = await harness.runtime.submit(first);
    const firstApproval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    const secondApproval = ((await harness.runtime.submit(second)) as {
      value: { approvalId: string; payloadDigest: string };
    }).value;
    expect(secondApproval.approvalId).not.toBe(firstApproval.approvalId);
    expect(secondApproval.payloadDigest).not.toBe(firstApproval.payloadDigest);
    expect(JSON.stringify(harness.runtime.snapshot())).not.toContain('firstSecret');
    expect(JSON.stringify(harness.journal.read())).not.toContain('firstSecret');

    await submit(harness.runtime, command({ id: 'approve-script', idempotencyKey: 'approve-script',
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: firstApproval.approvalId,
        payloadDigest: firstApproval.payloadDigest, decision: 'approve' } }));
    const completed = await harness.runtime.submit(first);
    expect(completed).toMatchObject({ status: 'succeeded', value: {
      value: { secretResult: 'returned-only-to-caller' }, sourceBytes: 19, resultBytes: 42, durationMs: 7,
    } });
    const stored = harness.runtime.snapshot().receipts.find((receipt) => receipt.actionId === first.id);
    expect(stored).toMatchObject({ sourceBytes: 19, resultBytes: 42, durationMs: 7 });
    expect(stored).not.toHaveProperty('value');
    expect(JSON.stringify(harness.journal.read())).not.toContain('returned-only-to-caller');
    expect(handlers.runBrowserScript).toHaveBeenCalledOnce();
  });

  it('records a document-changing browser script as unknown without retrying or retaining source and result data', async () => {
    handlers.runBrowserScript = vi.fn(async () => {
      throw Object.assign(new Error('script-source-secret result-secret'), {
        code: 'effect_unknown', ambiguous: true, invalidate: true,
      });
    });
    const harness = await createBrowserActionHarness();
    const action = command({ id: 'script-document-change', idempotencyKey: 'script-document-change',
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
        source: 'history.pushState({}, "", "/secret-source"); return "result-secret";',
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    const requested = await harness.runtime.submit(action);
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    await submit(harness.runtime, command({ id: 'approve-document-change', idempotencyKey: 'approve-document-change',
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } }));

    await expect(harness.runtime.submit(action)).resolves.toMatchObject({ status: 'unknown', code: 'effect_unknown' });
    await expect(harness.runtime.submit({ ...action, id: 'script-document-change-again' }))
      .resolves.toMatchObject({ status: 'unknown', code: 'effect_unknown' });
    expect(handlers.runBrowserScript).toHaveBeenCalledOnce();
    const durable = JSON.stringify({ snapshot: harness.runtime.snapshot(), journal: harness.journal.read() });
    expect(durable).not.toContain('secret-source');
    expect(durable).not.toContain('result-secret');
  });

  it.each([
    'args_too_large',
    'snapshot_too_large',
    'mutation_plan_invalid',
    'mutation_target_stale',
    'mutation_not_allowed',
    'target_unavailable',
  ])('preserves the stable browser script failure code %s', async (code) => {
    handlers.runBrowserScript = vi.fn(async () => {
      throw Object.assign(new Error(`${code}: secret`), { code });
    });
    const harness = await createBrowserActionHarness();
    const id = `stable-script-code-${code}`;
    const action = command({ id, idempotencyKey: id, kind: 'browser.script', ownerEpoch: 7,
      actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source: 'return null;',
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    const requested = await harness.runtime.submit(action);
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;

    await submit(harness.runtime, command({
      id: `${id}-approve`,
      idempotencyKey: `${id}-approve`,
      kind: 'approval.resolve',
      ownerEpoch: 7,
      payload: {
        approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest,
        decision: 'approve',
      },
    }));

    await expect(harness.runtime.submit(action)).resolves.toMatchObject({
      status: 'failed',
      code,
    });
    expect(JSON.stringify(harness.journal.read())).not.toContain('secret');
  });

  it.each([
    ['forged byte count', 'serialization_failed', () => ({ value: { leaked: 'result-secret' }, resultBytes: 0, durationMs: 1 })],
    ['oversized value', 'result_too_large', () => ({ value: 'x'.repeat(256 * 1024 + 1), resultBytes: 0, durationMs: 1 })],
    ['cyclic value', 'serialization_failed', () => { const value: Record<string, unknown> = { leaked: 'result-secret' }; value.self = value; return { value, resultBytes: 0, durationMs: 1 }; }],
    ['function value', 'serialization_failed', () => ({ value: { leaked: () => 'result-secret' }, resultBytes: 0, durationMs: 1 })],
    ['native value', 'serialization_failed', () => ({ value: new Date(), resultBytes: 0, durationMs: 1 })],
    ['unknown envelope keys', 'serialization_failed', () => ({ value: null, resultBytes: 4, durationMs: 1, injected: 'result-secret' })],
    ['excessive duration', 'serialization_failed', () => ({ value: null, resultBytes: 4, durationMs: 5_001 })],
  ])('rejects an untrusted browser script result with %s without retaining it', async (_kind, expectedCode, result) => {
    handlers.runBrowserScript = vi.fn(async () => result());
    const harness = await createBrowserActionHarness();
    const id = `invalid-script-result-${_kind.replaceAll(' ', '-')}`;
    const action = command({ id, idempotencyKey: id, kind: 'browser.script', ownerEpoch: 7,
      actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source: 'return "result-secret";',
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    const requested = await harness.runtime.submit(action);
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    await expect(submit(harness.runtime, command({ id: `${id}-approve`, idempotencyKey: `${id}-approve`,
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed', code: expectedCode });
    await expect(harness.runtime.submit(action)).resolves.toMatchObject({ status: 'failed', code: expectedCode });
    expect(handlers.runBrowserScript).toHaveBeenCalledOnce();
    const durable = JSON.stringify({ snapshot: harness.runtime.snapshot(), journal: harness.journal.read() });
    expect(durable).not.toContain('result-secret');
    expect(durable).not.toContain('"injected"');
    expect(durable).not.toContain('x'.repeat(1_024));
  });

  it.each([
    ['function', () => ({ callback: () => true })],
    ['native object', () => ({ when: new Date() })],
    ['cycle', () => { const value: Record<string, unknown> = {}; value.self = value; return value; }],
    ['oversized', () => ({ text: 'x'.repeat(256 * 1024 + 1) })],
  ])('rejects %s browser script arguments before approval and dispatch', async (_kind, args) => {
    const harness = await createBrowserActionHarness();
    const id = `invalid-script-args-${_kind.replaceAll(' ', '-')}`;
    const action = command({ id, idempotencyKey: id, kind: 'browser.script', ownerEpoch: 7,
      actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source: 'return args;', args: args(),
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    await expect(harness.runtime.submit(action)).resolves.toMatchObject({ status: 'failed' });
    expect(harness.runtime.snapshot().approvals).toHaveLength(0);
    expect(handlers.runBrowserScript).not.toHaveBeenCalled();
  });

  it('marks timed out browser scripts unknown without retrying them', async () => {
    vi.useFakeTimers();
    try {
      const runBrowserScript = vi.fn(() => new Promise<never>(() => undefined));
      const harness = await createBrowserActionHarness({ runBrowserScript });
      const action = browserScriptCommand(harness, 'script-timeout', 'return pending;');
      const requested = await harness.runtime.submit(action);
      const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
      const resolution = harness.runtime.submit(command({
        id: 'script-timeout-resolve', idempotencyKey: 'script-timeout-resolve',
        kind: 'approval.resolve', ownerEpoch: 7, payload: {
          approvalId: approval.approvalId, payloadDigest: approval.payloadDigest, decision: 'approve',
        },
      }));

      await vi.advanceTimersByTimeAsync(0);
      expect(runBrowserScript).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(resolution).resolves.toMatchObject({ status: 'unknown', code: 'effect_unknown' });

      const grant = await submit(harness.runtime, command({
        id: 'grant-after-timeout', idempotencyKey: 'grant-after-timeout', kind: 'lease.grant', ownerEpoch: 7,
        payload: { requestId: 'request-after-timeout', actorId: 'agent-review', taskId: 'task-review', ttlMs: 60_000,
          grants: [{ target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
            capabilities: ['browser.inspect'] }] },
      }));
      const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
      await expect(harness.runtime.submit(command({
        id: 'inspect-after-timeout', idempotencyKey: 'inspect-after-timeout',
        kind: 'browser.inspect', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
          taskId: 'task-review', leaseId: lease.id, leaseRevision: lease.revision,
          tabId: harness.tab.id, generation: harness.tab.generation,
        },
      }))).resolves.toMatchObject({ status: 'unknown', code: 'effect_unknown' });
      expect(handlers.inspectBrowser).not.toHaveBeenCalled();

      expect((harness.runtime as unknown as {
        resourceQueues: Map<string, unknown>;
      }).resourceQueues.size).toBe(1);
      harness.surfaces.upsertBrowserTab({
        id: harness.tab.id, projectRoot: harness.tab.projectRoot, worktreeRoot: harness.tab.worktreeRoot,
        providerId: 'replacement-provider', webviewLabel: 'replacement', url: harness.tab.url,
        title: harness.tab.title, loading: harness.tab.loading, viewport: harness.tab.viewport,
      });
      await harness.runtime.submit(command({
        id: 'prune-stale-quarantine', idempotencyKey: 'prune-stale-quarantine',
        kind: 'orchestration.execute', ownerEpoch: 7, payload: { request: {} },
      }));
      expect((harness.runtime as unknown as {
        resourceQueues: Map<string, unknown>;
      }).resourceQueues.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
