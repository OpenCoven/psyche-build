import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlRuntime } from '../../src/control/runtime.js';
import { ApprovalStore } from '../../src/control/approvals.js';
import { CapabilityLeaseStore } from '../../src/control/capabilityLeases.js';
import { createCanonicalElementSemantics } from '../../src/control/policy.js';
import { SurfaceRegistry } from '../../src/control/surfaces.js';
import {
  handlers,
  command,
  createMemoryJournal,
  submit,
  resetHandlers,
} from './fixtures.js';

describe('ControlRuntime', () => {
  beforeEach(resetHandlers);
  it('records unknown and never retries an ambiguous prompt', async () => {
    handlers.sendPrompt = vi.fn(async () => {
      throw Object.assign(new Error('connection closed'), { ambiguous: true });
    });
    const runtime = await ControlRuntime.create({
      ownerEpoch: 4,
      handlers,
      journal: createMemoryJournal(),
    });
    const lease = runtime.leases.delegate('%3', 'psyche-1', 'task-1', 60_000);
    const prompt = command({
      kind: 'pane.prompt',
      actor: { id: 'psyche-1', kind: 'psyche' },
      payload: {
        promptId: 'prompt-1',
        paneId: '%3',
        utf8: 'continue',
        contentHash: 'e256ee8e7aff6957a781d8328f0f68e26996564c81fa458da59fbca2305138ad',
        submitMode: 'text-and-enter',
        leaseRevision: lease.revision,
      },
    });
    expect(await runtime.submit(prompt)).toMatchObject({ status: 'unknown' });
    expect(await runtime.submit({ ...prompt, id: 'cmd-2' })).toMatchObject({ status: 'unknown' });
    expect(handlers.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('terminalizes an accepted crash-window command as unknown on restart', async () => {
    const journal = createMemoryJournal();
    await journal.append('command.requested', {
      commandId: 'cmd-crash',
      idempotencyKey: 'idem-crash',
    });
    await journal.append('command.accepted', {
      commandId: 'cmd-crash',
      idempotencyKey: 'idem-crash',
    });
    journal.recoverNonterminalCommands = vi.fn(async () => [
      await journal.append('command.unknown', {
        commandId: 'cmd-crash',
        idempotencyKey: 'idem-crash',
        code: 'recovered_ambiguous_command',
      }),
    ]);
    const runtime = await ControlRuntime.create({ ownerEpoch: 5, handlers, journal });
    expect(journal.recoverNonterminalCommands).toHaveBeenCalledTimes(1);
    expect(await submit(runtime, command({
      id: 'cmd-after-restart',
      idempotencyKey: 'idem-crash',
      ownerEpoch: 5,
    }))).toMatchObject({ status: 'unknown' });
    expect(handlers.sendPrompt).not.toHaveBeenCalled();
  });

  it('cancels queued automation before completing takeover', async () => {
    const runtime = await ControlRuntime.create({
      ownerEpoch: 4,
      handlers,
      journal: createMemoryJournal(),
    });
    const lease = runtime.leases.delegate('%3', 'psyche-1', 'task-1', 60_000);
    const release = runtime.blockPaneQueue('%3');
    const queued = submit(runtime, command({
      id: 'cmd-prompt',
      idempotencyKey: 'idem-prompt',
      kind: 'pane.prompt',
      actor: { id: 'psyche-1', kind: 'psyche' },
      payload: {
        promptId: 'prompt-queued',
        paneId: '%3',
        utf8: 'continue',
        contentHash: 'e256ee8e7aff6957a781d8328f0f68e26996564c81fa458da59fbca2305138ad',
        submitMode: 'text-and-enter',
        leaseRevision: lease.revision,
      },
    }));
    const takeover = submit(runtime, command({
      id: 'cmd-takeover',
      idempotencyKey: 'idem-takeover',
      kind: 'pane.takeover',
    }));
    release();
    await expect(queued).resolves.toMatchObject({
      status: 'rejected',
      code: 'automation_preempted',
    });
    await expect(takeover).resolves.toMatchObject({ status: 'succeeded' });
    expect(handlers.sendPrompt).not.toHaveBeenCalled();
  });

  it('grants exact surface authority and executes an allowed browser action once', async () => {
    handlers.actOnBrowser = vi.fn(async () => ({ pageText: 'sensitive page text' }));
    const journal = createMemoryJournal();
    const surfaces = new SurfaceRegistry();
    surfaces.upsertBrowserTab({
      id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider-1',
      webviewLabel: 'old', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 },
    });
    surfaces.upsertBrowserTab({
      id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider-1',
      webviewLabel: 'current', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 },
    });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const approvals = new ApprovalStore(() => new Date('2026-08-12T12:00:00.000Z'), () => 'approval-1');
    const runtime = await ControlRuntime.create({
      ownerEpoch: 7, handlers, journal, surfaces, capabilityLeases, approvals,
      resolveBrowserElementSemantics: ({ snapshotId, elementRef }) => {
        expect(snapshotId).toBe('snapshot-1');
        expect(elementRef).toBe('e17');
        return createCanonicalElementSemantics({ role: 'button', submit: false, secret: false });
      },
    });
    const grant = await submit(runtime, command({
      id: 'grant-1', idempotencyKey: 'grant-1', ownerEpoch: 7, kind: 'lease.grant',
      payload: {
        requestId: 'request-1', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
        grants: [{ target: { kind: 'browser_tab', id: 'tab-1', generation: 2 }, capabilities: ['browser.interact'] }],
      },
    }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const outcome = await submit(runtime, command({
      id: 'cmd-click', idempotencyKey: 'idem-click', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: 'agent-1', kind: 'psyche' }, createdAt: '2026-08-12T12:00:00.000Z',
      payload: {
        taskId: 'task-1', leaseId: lease.id, leaseRevision: lease.revision,
        tabId: 'tab-1', generation: 2, snapshotId: 'snapshot-1',
        action: { kind: 'click', elementRef: 'e17', semantic: { role: 'button', name: 'Refresh', submit: true } },
      },
    }));
    expect(outcome).toMatchObject({ status: 'succeeded', value: { state: 'succeeded' } });
    expect(handlers.actOnBrowser).toHaveBeenCalledTimes(1);
    expect(handlers.actOnBrowser).toHaveBeenCalledWith(expect.objectContaining({
      action: { kind: 'click', elementRef: 'e17' },
    }));
    expect(JSON.stringify(runtime.snapshot())).not.toContain('sensitive page text');
    expect(JSON.stringify(journal.read())).not.toContain('sensitive page text');
  });

  it('returns approval_required without holding the resource queue or invoking the handler', async () => {
    const surfaces = new SurfaceRegistry();
    surfaces.upsertBrowserTab({
      id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider-1',
      webviewLabel: 'current', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 },
    });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const approvals = new ApprovalStore(() => new Date('2026-08-12T12:00:00.000Z'), () => 'approval-1');
    const runtime = await ControlRuntime.create({
      ownerEpoch: 7, handlers, journal: createMemoryJournal(), surfaces, capabilityLeases, approvals,
      resolveBrowserElementSemantics: () => createCanonicalElementSemantics({ role: 'button', submit: true }),
    });
    const grant = await submit(runtime, command({
      id: 'grant-1', idempotencyKey: 'grant-1', ownerEpoch: 7, kind: 'lease.grant',
      payload: {
        requestId: 'request-1', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
        grants: [{ target: { kind: 'browser_tab', id: 'tab-1', generation: 1 }, capabilities: ['browser.interact', 'browser.history'] }],
      },
    }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const outcome = await submit(runtime, command({
      id: 'cmd-submit', idempotencyKey: 'idem-submit', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: 'agent-1', kind: 'psyche' },
      payload: {
        taskId: 'task-1', leaseId: lease.id, leaseRevision: lease.revision,
        tabId: 'tab-1', generation: 1, snapshotId: 'snapshot-1',
        action: { kind: 'submit', elementRef: 'e17' },
      },
    }));
    expect(outcome).toMatchObject({
      status: 'succeeded', value: { state: 'approval_required', approvalId: 'approval-1' },
    });
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
    await expect(submit(runtime, command({
      id: 'cmd-reload', idempotencyKey: 'idem-reload', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: 'agent-1', kind: 'psyche' }, payload: {
        taskId: 'task-1', leaseId: lease.id, leaseRevision: lease.revision,
        tabId: 'tab-1', generation: 1, action: { kind: 'reload' },
      },
    }))).resolves.toMatchObject({ status: 'succeeded' });
    expect(handlers.actOnBrowser).toHaveBeenCalledTimes(1);
  });

  it('rejects agent authority administration', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    for (const kind of ['lease.grant', 'lease.revoke', 'approval.resolve'] as const) {
      const outcome = await submit(runtime, command({
        id: `cmd-${kind}`, idempotencyKey: `idem-${kind}`, kind, ownerEpoch: 7,
        actor: { id: 'agent-1', kind: 'psyche' }, payload: {},
      }));
      expect(outcome).toMatchObject({ status: 'rejected', code: 'operator_required' });
    }
  });

  it('resolves an approval by revalidating the immutable original action', async () => {
    const surfaces = new SurfaceRegistry();
    surfaces.upsertBrowserTab({
      id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider-1',
      webviewLabel: 'current', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 },
    });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const approvals = new ApprovalStore(() => new Date('2026-08-12T12:00:00.000Z'), () => 'approval-1');
    const resolver = vi.fn(() => createCanonicalElementSemantics({ role: 'button', submit: true }));
    const journal = createMemoryJournal();
    const runtime = await ControlRuntime.create({
      ownerEpoch: 7, handlers, journal, surfaces, capabilityLeases, approvals,
      resolveBrowserElementSemantics: resolver,
    });
    const grant = await submit(runtime, command({
      id: 'grant-1', idempotencyKey: 'grant-1', ownerEpoch: 7, kind: 'lease.grant',
      payload: {
        requestId: 'request-1', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
        grants: [{ target: { kind: 'browser_tab', id: 'tab-1', generation: 1 }, capabilities: ['browser.interact'] }],
      },
    }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const original = command({
      id: 'cmd-submit', idempotencyKey: 'idem-submit', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: 'agent-1', kind: 'psyche' },
      payload: {
        taskId: 'task-1', leaseId: lease.id, leaseRevision: lease.revision,
        tabId: 'tab-1', generation: 1, snapshotId: 'snapshot-1',
        action: { kind: 'submit', elementRef: 'e17' },
      },
    });
    const requested = await runtime.submit(original);
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    ((original as unknown as { payload: { action: { elementRef: string } } }).payload.action).elementRef = 'attacker-ref';
    await expect(submit(runtime, command({
      id: 'resolve-bad', idempotencyKey: 'resolve-bad', kind: 'approval.resolve', ownerEpoch: 7,
      payload: { approvalId: approval.approvalId, payloadDigest: '0'.repeat(64), decision: 'approve' },
    }))).resolves.toMatchObject({ status: 'failed', code: 'approval_digest_mismatch' });
    await expect(submit(runtime, command({
      id: 'resolve-good', idempotencyKey: 'resolve-good', kind: 'approval.resolve', ownerEpoch: 7,
      payload: { approvalId: approval.approvalId, payloadDigest: approval.payloadDigest, decision: 'approve' },
    }))).resolves.toMatchObject({ status: 'succeeded', value: { state: 'succeeded' } });
    await expect(runtime.submit(original)).resolves.toMatchObject({
      status: 'succeeded', value: { state: 'succeeded' },
    });
    const recovered = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal,
      surfaces, capabilityLeases, approvals });
    await expect(recovered.submit(original)).resolves.toEqual({ status: 'succeeded' });
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(handlers.actOnBrowser).toHaveBeenCalledTimes(1);
    expect(handlers.actOnBrowser).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({ elementRef: 'e17' }),
    }));
  });

  it('records an ambiguous browser effect as unknown and never retries it', async () => {
    handlers.actOnBrowser = vi.fn(async () => {
      throw Object.assign(new Error('provider acknowledgement timed out'), {
        code: 'action_timeout', ambiguous: true,
      });
    });
    const surfaces = new SurfaceRegistry();
    surfaces.upsertBrowserTab({
      id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider-1',
      webviewLabel: 'current', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 },
    });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const journal = createMemoryJournal();
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal, surfaces, capabilityLeases });
    const grant = await submit(runtime, command({
      id: 'grant-1', idempotencyKey: 'grant-1', ownerEpoch: 7, kind: 'lease.grant',
      payload: { requestId: 'r', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
        grants: [{ target: { kind: 'browser_tab', id: 'tab-1', generation: 1 }, capabilities: ['browser.history'] }] },
    }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const action = command({ id: 'reload', idempotencyKey: 'reload', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: 'agent-1', kind: 'psyche' }, payload: { taskId: 'task-1', leaseId: lease.id,
        leaseRevision: lease.revision, tabId: 'tab-1', generation: 1, action: { kind: 'reload' } } });
    await expect(runtime.submit(action)).resolves.toMatchObject({ status: 'unknown', code: 'effect_unknown' });
    await expect(runtime.submit({ ...action, id: 'reload-again' })).resolves.toMatchObject({ status: 'unknown' });
    const restarted = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal, surfaces, capabilityLeases });
    await expect(restarted.submit({ ...action, id: 'reload-after-restart' }))
      .resolves.toMatchObject({ status: 'unknown', code: 'effect_unknown' });
    expect(handlers.actOnBrowser).toHaveBeenCalledTimes(1);
  });
});
