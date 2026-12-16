import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlRuntime } from '../../src/control/runtime.js';
import { ApprovalStore } from '../../src/control/approvals.js';
import { CapabilityLeaseStore } from '../../src/control/capabilityLeases.js';
import { ControlJournal } from '../../src/control/journal.js';
import { createCanonicalElementSemantics } from '../../src/control/policy.js';
import { SurfaceRegistry } from '../../src/control/surfaces.js';
import type { ControlCommand } from '../../src/control/types.js';
import {
  handlers,
  command,
  newJournalRoot,
  createMemoryJournal,
  submit,
  createBrowserActionHarness,
  requestReviewApproval,
  resetHandlers,
} from './fixtures.js';

describe('ControlRuntime', () => {
  beforeEach(resetHandlers);
  it('revalidates lease expiry before an approved effect', async () => {
    let now = new Date('2026-08-12T12:00:00.000Z');
    const clock = () => now;
    const surfaces = new SurfaceRegistry();
    surfaces.upsertBrowserTab({ id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'p',
      webviewLabel: 'w', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 } });
    const capabilityLeases = new CapabilityLeaseStore(clock, 7);
    const approvals = new ApprovalStore(clock, () => 'approval-expiry');
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal(),
      surfaces, capabilityLeases, approvals,
      resolveBrowserElementSemantics: () => createCanonicalElementSemantics({ role: 'button', submit: true }) });
    const grant = await submit(runtime, command({ id: 'g', idempotencyKey: 'g', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'r', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
        grants: [{ target: { kind: 'browser_tab', id: 'tab-1', generation: 1 }, capabilities: ['browser.interact'] }] } }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const requested = await submit(runtime, command({ id: 'a', idempotencyKey: 'a', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: 'agent-1', kind: 'psyche' }, payload: { taskId: 'task-1', leaseId: lease.id,
        leaseRevision: lease.revision, tabId: 'tab-1', generation: 1, snapshotId: 's',
        action: { kind: 'submit', elementRef: 'e' } } }));
    const approval = (requested as { value: { approvalId: string; payloadDigest: string } }).value;
    now = new Date('2026-08-12T12:01:01.000Z');
    await expect(submit(runtime, command({ id: 'resolve', idempotencyKey: 'resolve', kind: 'approval.resolve', ownerEpoch: 7,
      payload: { approvalId: approval.approvalId, payloadDigest: approval.payloadDigest, decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed', code: 'lease_expired' });
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('revokes matching authority on provider removal, pane takeover, and owner restart', async () => {
    const surfaces = new SurfaceRegistry();
    const tab = surfaces.upsertBrowserTab({ id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'p',
      webviewLabel: 'w', url: 'https://example.test', title: 'Example', loading: false,
      viewport: { width: 800, height: 600 } });
    const pane = surfaces.upsertPane({ id: 'pane-1', projectRoot: '/repo', worktreeRoot: '/repo', tmuxPaneId: '%1',
      writable: true, outputSequence: 0 });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal(), surfaces, capabilityLeases });
    for (const [requestId, target, capabilities] of [
      ['tab-r', { kind: 'browser_tab', id: tab.id, generation: tab.generation }, ['browser.history']],
      ['pane-r', { kind: 'pane', id: pane.id, generation: pane.generation }, ['pane.input']],
    ] as const) {
      await submit(runtime, command({ id: requestId, idempotencyKey: requestId, kind: 'lease.grant', ownerEpoch: 7,
        payload: { requestId, actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000, grants: [{ target, capabilities }] } }));
    }
    await submit(runtime, command({ id: 'remove', idempotencyKey: 'remove', kind: 'provider.resource.remove', ownerEpoch: 7,
      payload: { id: tab.id, generation: tab.generation } }));
    expect(runtime.snapshot().capabilityLeases).toHaveLength(1);
    await submit(runtime, command({ id: 'takeover', idempotencyKey: 'takeover', kind: 'pane.takeover', ownerEpoch: 7,
      payload: { paneId: pane.id } }));
    expect(runtime.snapshot().capabilityLeases).toHaveLength(0);

    capabilityLeases.grant({ requestId: 'old-owner', actorId: 'agent-1', taskId: 'task-1', grantedBy: 'operator',
      ttlMs: 60_000, grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }] });
    const restarted = await ControlRuntime.create({ ownerEpoch: 8, handlers, journal: createMemoryJournal(),
      capabilityLeases });
    expect(restarted.snapshot().capabilityLeases).toHaveLength(0);
  });

  it('removes only the exact provider resource named by a remove frame', async () => {
    const surfaces = new SurfaceRegistry();
    const first = surfaces.upsertBrowserTab({ id: 'tab-1', projectRoot: '/repo', worktreeRoot: '/repo',
      providerId: 'desktop-1', webviewLabel: 'one', url: 'https://one.test', title: 'One', loading: false,
      viewport: { width: 800, height: 600 } });
    const second = surfaces.upsertBrowserTab({ id: 'tab-2', projectRoot: '/repo', worktreeRoot: '/repo',
      providerId: 'desktop-1', webviewLabel: 'two', url: 'https://two.test', title: 'Two', loading: false,
      viewport: { width: 800, height: 600 } });
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal(), surfaces });

    await submit(runtime, command({ id: 'remove-one', idempotencyKey: 'remove-one',
      kind: 'provider.resource.remove', ownerEpoch: 7,
      payload: { id: first.id, generation: first.generation } }));

    expect(runtime.surfaces.get(first.id)).toBeUndefined();
    expect(runtime.surfaces.get(second.id)).toEqual(second);
  });

  it('uses blockPaneQueue as an alias for the current pane resource queue', async () => {
    const surfaces = new SurfaceRegistry();
    const pane = surfaces.upsertPane({ id: 'pane-shared', projectRoot: '/repo', worktreeRoot: '/repo',
      tmuxPaneId: '%9', writable: true, outputSequence: 0 });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal(),
      surfaces, capabilityLeases });
    const grant = await submit(runtime, command({ id: 'grant-pane', idempotencyKey: 'grant-pane',
      kind: 'lease.grant', ownerEpoch: 7, payload: { requestId: 'pane-request', actorId: 'agent-1',
        taskId: 'task-1', ttlMs: 60_000, grants: [{ target: { kind: 'pane', id: pane.id,
          generation: pane.generation }, capabilities: ['pane.input'] }] } }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const release = runtime.blockPaneQueue(pane.id);
    const pending = submit(runtime, command({ id: 'pane-action', idempotencyKey: 'pane-action',
      kind: 'pane.action', ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' }, payload: {
        taskId: 'task-1', leaseId: lease.id, leaseRevision: lease.revision, paneId: pane.id,
        generation: pane.generation, action: { kind: 'send_text', text: 'status' },
      } }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(handlers.actOnPane).not.toHaveBeenCalled();
    release();
    await expect(pending).resolves.toMatchObject({ status: 'succeeded' });
    expect(handlers.actOnPane).toHaveBeenCalledTimes(1);
  });

  it('serializes legacy pane commands and pane.action on one resource queue', async () => {
    let releaseResize!: () => void;
    handlers.resizePane = vi.fn(() => new Promise<void>((resolve) => { releaseResize = resolve; }));
    const surfaces = new SurfaceRegistry();
    const pane = surfaces.upsertPane({ id: 'pane-serialized', projectRoot: '/repo', worktreeRoot: '/repo',
      tmuxPaneId: '%10', writable: true, outputSequence: 0 });
    const capabilityLeases = new CapabilityLeaseStore(() => new Date('2026-08-12T12:00:00.000Z'), 7);
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal(),
      surfaces, capabilityLeases });
    const grant = await submit(runtime, command({ id: 'grant-serialized', idempotencyKey: 'grant-serialized',
      kind: 'lease.grant', ownerEpoch: 7, payload: { requestId: 'serialized-request', actorId: 'agent-1',
        taskId: 'task-1', ttlMs: 60_000, grants: [{ target: { kind: 'pane', id: pane.id,
          generation: pane.generation }, capabilities: ['pane.input'] }] } }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const legacy = submit(runtime, command({ id: 'legacy-resize', idempotencyKey: 'legacy-resize',
      kind: 'pane.resize', ownerEpoch: 7, payload: { paneId: pane.id, cols: 100, rows: 30 } }));
    await vi.waitFor(() => expect(handlers.resizePane).toHaveBeenCalledTimes(1));
    const surface = submit(runtime, command({ id: 'surface-input', idempotencyKey: 'surface-input',
      kind: 'pane.action', ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' }, payload: {
        taskId: 'task-1', leaseId: lease.id, leaseRevision: lease.revision, paneId: pane.id,
        generation: pane.generation, action: { kind: 'send_text', text: 'after resize' },
      } }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(handlers.actOnPane).not.toHaveBeenCalled();
    releaseResize();
    await expect(legacy).resolves.toMatchObject({ status: 'succeeded' });
    await expect(surface).resolves.toMatchObject({ status: 'succeeded' });
    expect(handlers.actOnPane).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(
      (runtime as unknown as { resourceQueues: Map<string, unknown> }).resourceQueues.size,
    ).toBe(0));
  });

  it('journals a bounded redacted receipt for failed surface effects', async () => {
    const actOnBrowser = vi.fn(async () => {
      throw Object.assign(new Error('password=do-not-persist'), { code: 'secret-backend-code' });
    });
    const { runtime, journal, tab, lease } = await createBrowserActionHarness({ actOnBrowser });
    await expect(submit(runtime, command({ id: 'failed-effect', idempotencyKey: 'failed-effect',
      kind: 'browser.action', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: lease.id, leaseRevision: lease.revision, tabId: tab.id,
        generation: tab.generation, action: { kind: 'reload' },
      } }))).resolves.toMatchObject({ status: 'failed', code: 'effect_failed' });
    const serialized = JSON.stringify(journal.read());
    expect(serialized).not.toContain('password=do-not-persist');
    expect(serialized).not.toContain('secret-backend-code');
    expect(journal.read().at(-1)?.payload).toMatchObject({
      receipt: { actionId: 'failed-effect', state: 'failed', code: 'effect_failed' },
    });
  });

  it('rejects future owner epochs before administrative mutation', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const administrative = [
      command({ id: 'future-grant', idempotencyKey: 'future-grant', kind: 'lease.grant', ownerEpoch: 8,
        payload: { requestId: 'future', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
          grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }] } }),
      command({ id: 'future-revoke', idempotencyKey: 'future-revoke', kind: 'lease.revoke', ownerEpoch: 8,
        payload: { leaseId: 'lease-missing' } }),
      command({ id: 'future-resolve', idempotencyKey: 'future-resolve', kind: 'approval.resolve', ownerEpoch: 8,
        payload: { approvalId: 'approval-missing', payloadDigest: 'a'.repeat(64), decision: 'approve' } }),
      command({ id: 'future-upsert', idempotencyKey: 'future-upsert', kind: 'provider.resource.upsert', ownerEpoch: 8,
        payload: { resource: { id: 'future-tab', kind: 'browser_tab', generation: 1, projectRoot: '/repo',
          worktreeRoot: '/repo', providerId: 'provider', webviewLabel: 'future', url: 'https://example.test',
          title: 'Future', loading: false, viewport: { width: 800, height: 600 } } } }),
      command({ id: 'future-remove', idempotencyKey: 'future-remove', kind: 'provider.resource.remove', ownerEpoch: 8,
        payload: { id: 'future-tab', generation: 1 } }),
    ];
    for (const administrativeCommand of administrative) {
      await expect(runtime.submit(administrativeCommand))
        .resolves.toMatchObject({ status: 'rejected', code: 'stale_owner_epoch' });
    }
    expect(runtime.snapshot().capabilityLeases).toHaveLength(0);
    expect(runtime.snapshot().resources).toHaveLength(0);
  });

  it('rejects an agent lease renewal without changing the revision', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const payload = { requestId: 'renewal', actorId: 'agent-1', taskId: 'task-1', ttlMs: 60_000,
      grants: [{ target: { kind: 'project' as const, id: '/repo' }, capabilities: ['pane.create' as const] }] };
    await submit(runtime, command({ id: 'initial-grant', idempotencyKey: 'initial-grant',
      kind: 'lease.grant', ownerEpoch: 7, payload }));
    await expect(submit(runtime, command({ id: 'agent-renewal', idempotencyKey: 'agent-renewal',
      kind: 'lease.grant', ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' }, payload })))
      .resolves.toMatchObject({ status: 'rejected', code: 'operator_required' });
    expect(runtime.snapshot().capabilityLeases).toMatchObject([{ revision: 1 }]);
  });

  it('fails approval resumption after a lease revision changes', async () => {
    const harness = await createBrowserActionHarness();
    const approval = await requestReviewApproval(harness);
    harness.capabilityLeases.grant({
      requestId: 'test-request:grant-review', actorId: 'agent-review', taskId: 'task-review',
      grantedBy: 'human-1', ttlMs: 60_000,
      grants: [{ target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
        capabilities: ['browser.interact', 'browser.history', 'browser.script'] }],
    });
    await expect(submit(harness.runtime, command({ id: 'resolve-revision', idempotencyKey: 'resolve-revision',
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed', code: 'lease_revision_mismatch' });
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action', state: 'failed', code: 'action_invalidated',
    }));
    expect(harness.runtime.snapshot().receipts).not.toContainEqual(expect.objectContaining({
      actionId: 'approval-action', state: 'approval_required',
    }));
    expect(harness.journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.failed', payload: expect.objectContaining({
        commandId: 'approval-action', idempotencyKey: 'approval-action',
        receipt: expect.objectContaining({ actionId: 'approval-action', code: 'action_invalidated' }),
      }),
    }));
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('replaces approval_required immediately when its lease is revoked', async () => {
    const harness = await createBrowserActionHarness();
    await requestReviewApproval(harness);
    await submit(harness.runtime, command({ id: 'revoke-review', idempotencyKey: 'revoke-review',
      kind: 'lease.revoke', ownerEpoch: 7, payload: { leaseId: harness.lease.id } }));
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action', state: 'failed', code: 'action_invalidated',
    }));
    expect(harness.journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.failed', payload: expect.objectContaining({
        commandId: 'approval-action', idempotencyKey: 'approval-action',
        receipt: expect.objectContaining({ code: 'action_invalidated' }),
      }),
    }));
  });

  it('terminalizes passive approval expiry during snapshot polling', async () => {
    let now = new Date('2026-08-12T12:00:00.000Z');
    const clock = () => now;
    const journal = createMemoryJournal();
    const surfaces = new SurfaceRegistry();
    const tab = surfaces.upsertBrowserTab({ id: 'expiry-tab', projectRoot: '/repo', worktreeRoot: '/repo',
      providerId: 'provider', webviewLabel: 'expiry', url: 'https://example.test', title: 'Expiry',
      loading: false, viewport: { width: 800, height: 600 } });
    const capabilityLeases = new CapabilityLeaseStore(clock, 7);
    const approvals = new ApprovalStore(clock, () => 'passive-expiry');
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal, surfaces,
      capabilityLeases, approvals });
    const grant = await submit(runtime, command({ id: 'expiry-grant', idempotencyKey: 'expiry-grant',
      kind: 'lease.grant', ownerEpoch: 7, payload: { requestId: 'expiry-request', actorId: 'agent-expiry',
        taskId: 'task-expiry', ttlMs: 10 * 60_000, grants: [{ target: { kind: 'browser_tab', id: tab.id,
          generation: tab.generation }, capabilities: ['browser.script'] }] } }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    await submit(runtime, command({ id: 'expiring-action', idempotencyKey: 'expiring-action',
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'agent-expiry', kind: 'psyche' }, payload: {
        taskId: 'task-expiry', leaseId: lease.id, leaseRevision: lease.revision, tabId: tab.id,
        generation: tab.generation, source: 'return window.localStorage.secretToken',
      } }));
    expect(runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'expiring-action', state: 'approval_required',
    }));
    now = new Date('2026-08-12T12:05:01.000Z');
    const snapshot = runtime.snapshot();
    expect(snapshot.receipts).toContainEqual(expect.objectContaining({
      actionId: 'expiring-action', state: 'failed', code: 'approval_expired',
    }));
    await vi.waitFor(() => expect(journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.failed', payload: expect.objectContaining({
        commandId: 'expiring-action', idempotencyKey: 'expiring-action',
        receipt: expect.objectContaining({ actionId: 'expiring-action', code: 'approval_expired' }),
      }),
    })));
    expect(JSON.stringify(snapshot)).not.toContain('secretToken');
    expect(JSON.stringify(journal.read())).not.toContain('secretToken');
    expect(handlers.runBrowserScript).not.toHaveBeenCalled();
    await expect(submit(runtime, command({ id: 'late-resolve', idempotencyKey: 'late-resolve',
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: 'passive-expiry',
        payloadDigest: 'a'.repeat(64), decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed' });
    expect(runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'expiring-action', state: 'failed', code: 'approval_expired',
    }));
  });

  it('terminalizes expired approval A when approval-requiring B arrives without polling', async () => {
    let now = new Date('2026-08-12T12:00:00.000Z');
    let approvalId = 0;
    const clock = () => now;
    const journal = createMemoryJournal();
    const surfaces = new SurfaceRegistry();
    const tab = surfaces.upsertBrowserTab({ id: 'rolling-expiry-tab', projectRoot: '/repo',
      worktreeRoot: '/repo', providerId: 'provider', webviewLabel: 'rolling',
      url: 'https://example.test', title: 'Rolling', loading: false,
      viewport: { width: 800, height: 600 } });
    const capabilityLeases = new CapabilityLeaseStore(clock, 7);
    const approvals = new ApprovalStore(clock, () => `rolling-approval-${++approvalId}`);
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal, surfaces,
      capabilityLeases, approvals });
    const grant = await submit(runtime, command({ id: 'rolling-grant', idempotencyKey: 'rolling-grant',
      kind: 'lease.grant', ownerEpoch: 7, payload: { requestId: 'rolling-request', actorId: 'rolling-agent',
        taskId: 'rolling-task', ttlMs: 10 * 60_000, grants: [{ target: { kind: 'browser_tab', id: tab.id,
          generation: tab.generation }, capabilities: ['browser.script'] }] } }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const scriptAction = (id: string, source: string) => command({ id, idempotencyKey: id,
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'rolling-agent', kind: 'psyche' }, payload: {
        taskId: 'rolling-task', leaseId: lease.id, leaseRevision: lease.revision, tabId: tab.id,
        generation: tab.generation, source,
      } });
    await expect(runtime.submit(scriptAction('rolling-a', 'return secretA')))
      .resolves.toMatchObject({ status: 'succeeded', value: { state: 'approval_required' } });
    now = new Date('2026-08-12T12:05:01.000Z');
    await expect(runtime.submit(scriptAction('rolling-b', 'return secretB')))
      .resolves.toMatchObject({ status: 'succeeded', value: { state: 'approval_required' } });
    expect(runtime.snapshot().receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ actionId: 'rolling-a', state: 'failed', code: 'approval_expired' }),
      expect.objectContaining({ actionId: 'rolling-b', state: 'approval_required' }),
    ]));
    await vi.waitFor(() => expect(journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.failed', payload: expect.objectContaining({
        commandId: 'rolling-a', idempotencyKey: 'rolling-a',
        receipt: expect.objectContaining({ actionId: 'rolling-a', code: 'approval_expired' }),
      }),
    })));
    expect(JSON.stringify(runtime.snapshot())).not.toContain('secretA');
    expect(JSON.stringify(journal.read())).not.toContain('secretA');
    expect(JSON.stringify(journal.read())).not.toContain('secretB');
    expect(handlers.runBrowserScript).not.toHaveBeenCalled();
  });

  it('rejects approval substitution while retaining only payload hashes', async () => {
    const harness = await createBrowserActionHarness();
    const first = command({ id: 'substitution-action', idempotencyKey: 'substitution-first',
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, source: 'return secretAlpha',
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
    await expect(harness.runtime.submit(first))
      .resolves.toMatchObject({ status: 'succeeded', value: { state: 'approval_required' } });
    await expect(harness.runtime.submit({ ...first, idempotencyKey: 'substitution-second',
      payload: { ...first.payload, source: 'return secretBeta' } }))
      .resolves.toMatchObject({ status: 'failed', code: 'approval_action_conflict' });
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'substitution-action', state: 'approval_required',
    }));
    expect(harness.runtime.snapshot().approvals).toHaveLength(1);
    const serialized = JSON.stringify(harness.runtime.snapshot());
    expect(serialized).not.toContain('secretAlpha');
    expect(serialized).not.toContain('secretBeta');
    expect(serialized).toContain('executablePayloadDigest');
  });

  it.each([
    ['secret text',
      { kind: 'type', elementRef: 'secret-field', text: 'alpha' },
      { kind: 'type', elementRef: 'secret-field', text: 'beta' }],
    ['same-basename upload',
      { kind: 'upload', elementRef: 'upload', path: '/first/same.txt' },
      { kind: 'upload', elementRef: 'upload', path: '/second/same.txt' }],
    ['permission decision',
      { kind: 'permission_response', permission: 'camera', origin: 'https://example.test', decision: 'allow' },
      { kind: 'permission_response', permission: 'camera', origin: 'https://example.test', decision: 'deny' }],
  ] as const)('binds approval to complete canonical %s payload', async (_label, firstAction, secondAction) => {
    const harness = await createBrowserActionHarness({
      resolver: () => createCanonicalElementSemantics({ role: 'textbox', submit: false, secret: true }),
    });
    const action = command({ id: 'canonical-substitution', idempotencyKey: 'canonical-first',
      kind: 'browser.action', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
        ...('elementRef' in firstAction ? { snapshotId: 'snapshot-review' } : {}), action: firstAction,
      } }) as unknown as Extract<ControlCommand, { kind: 'browser.action' }>;
    await expect(harness.runtime.submit(action))
      .resolves.toMatchObject({ status: 'succeeded', value: { state: 'approval_required' } });
    const substituted = { ...action, idempotencyKey: 'canonical-second', payload: {
      ...action.payload,
      ...('elementRef' in secondAction ? { snapshotId: 'snapshot-review' } : {}),
      action: secondAction,
    } } as unknown as Extract<ControlCommand, { kind: 'browser.action' }>;
    await expect(harness.runtime.submit(substituted))
      .resolves.toMatchObject({ status: 'failed', code: 'approval_action_conflict' });
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'canonical-substitution', state: 'approval_required',
    }));
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('exposes distinct sanitized permission decisions in approval snapshot and journal', async () => {
    const harness = await createBrowserActionHarness();
    const permission = (id: string, decision: 'allow' | 'deny') => command({ id, idempotencyKey: id,
      kind: 'browser.action', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
        action: { kind: 'permission_response', permission: 'camera',
          origin: 'https://user:pass@example.test/path?token=secret#fragment', decision },
      } });
    await harness.runtime.submit(permission('allow-permission', 'allow'));
    await harness.runtime.submit(permission('deny-permission', 'deny'));
    const approvals = harness.runtime.snapshot().approvals;
    expect(approvals.map((approval) => approval.effect.target)).toEqual([
      'allow camera for https://example.test/path',
      'deny camera for https://example.test/path',
    ]);
    expect(approvals[0].payloadDigest).not.toBe(approvals[1].payloadDigest);
    const serialized = JSON.stringify(harness.journal.read());
    expect(serialized).toContain('allow camera for https://example.test/path');
    expect(serialized).toContain('deny camera for https://example.test/path');
    expect(serialized).not.toContain('user:pass');
    expect(serialized).not.toContain('token=secret');
    expect(serialized).not.toContain('#fragment');
  });

  it.each([
    'camera token=runtimeSecret',
    'camera\nruntimeSecret',
    'camera\u0000runtimeSecret',
    'x'.repeat(65),
  ])('does not leak unsafe permission label through snapshot or journal', async (permissionLabel) => {
    const harness = await createBrowserActionHarness();
    await submit(harness.runtime, command({ id: `unsafe-${permissionLabel.length}`,
      idempotencyKey: `unsafe-${permissionLabel.length}-${permissionLabel.charCodeAt(0)}`,
      kind: 'browser.action', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
        action: { kind: 'permission_response', permission: permissionLabel,
          origin: 'https://example.test', decision: 'allow' },
      } }));
    expect(harness.runtime.snapshot().approvals[0]?.effect.target).toBe('[redacted]');
    expect(JSON.stringify(harness.runtime.snapshot())).not.toContain(permissionLabel);
    expect(JSON.stringify(harness.journal.read())).not.toContain(permissionLabel);
  });

  it('revokes old authority when provider upsert replaces a browser binding', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const resource = { id: 'replace-tab', kind: 'browser_tab' as const, generation: 1,
      projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider', webviewLabel: 'first',
      url: 'https://example.test', title: 'Replace', loading: false,
      viewport: { width: 800, height: 600 } };
    await submit(runtime, command({ id: 'upsert-first', idempotencyKey: 'upsert-first',
      kind: 'provider.resource.upsert', ownerEpoch: 7, payload: { resource } }));
    const grant = await submit(runtime, command({ id: 'replace-grant', idempotencyKey: 'replace-grant',
      kind: 'lease.grant', ownerEpoch: 7, payload: { requestId: 'replace-request', actorId: 'replace-agent',
        taskId: 'replace-task', ttlMs: 60_000, grants: [{ target: { kind: 'browser_tab', id: resource.id,
          generation: 1 }, capabilities: ['browser.script'] }] } }));
    const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    await submit(runtime, command({ id: 'replace-action', idempotencyKey: 'replace-action',
      kind: 'browser.script', ownerEpoch: 7, actor: { id: 'replace-agent', kind: 'psyche' }, payload: {
        taskId: 'replace-task', leaseId: lease.id, leaseRevision: lease.revision, tabId: resource.id,
        generation: 1, source: 'return replacementSecret',
      } }));
    await submit(runtime, command({ id: 'upsert-replacement', idempotencyKey: 'upsert-replacement',
      kind: 'provider.resource.upsert', ownerEpoch: 7,
      payload: { resource: { ...resource, webviewLabel: 'second' } } }));
    expect(runtime.snapshot().capabilityLeases).toHaveLength(0);
    expect(runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'replace-action', state: 'failed', code: 'action_invalidated',
    }));
    expect(JSON.stringify(runtime.snapshot())).not.toContain('replacementSecret');
  });

  it.each([
    [{ projectRoot: '/other', worktreeRoot: '/other' }, 'cross-project'],
    [{ projectRoot: '/repo', worktreeRoot: '/outside' }, 'cross-worktree'],
  ])('rejects provider registration outside owner scope: %s', async (scope, label) => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    await expect(submit(runtime, command({ id: label, idempotencyKey: label,
      kind: 'provider.resource.upsert', ownerEpoch: 7, payload: { resource: {
        id: label, kind: 'browser_tab', generation: 1, ...scope, providerId: 'provider',
        webviewLabel: label, url: 'https://example.test', title: label, loading: false,
        viewport: { width: 800, height: 600 },
      } } }))).resolves.toMatchObject({ status: 'failed', code: 'resource_scope_mismatch' });
    expect(runtime.snapshot().resources).toHaveLength(0);
  });

  it('fails approval resumption after the resource generation changes', async () => {
    const harness = await createBrowserActionHarness();
    const approval = await requestReviewApproval(harness);
    harness.surfaces.upsertBrowserTab({ ...harness.tab, webviewLabel: 'replacement' });
    await expect(submit(harness.runtime, command({ id: 'resolve-generation', idempotencyKey: 'resolve-generation',
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed', code: 'resource_replaced' });
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action', state: 'failed', code: 'action_invalidated',
    }));
    expect(harness.journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.failed', payload: expect.objectContaining({
        commandId: 'approval-action', receipt: expect.objectContaining({ code: 'action_invalidated' }),
      }),
    }));
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ['snapshot identity', 'snapshot_replaced'],
    ['element reference', 'element_ref_missing'],
  ])('fails approval resumption after the %s changes', async (_label, code) => {
    let activeSnapshot = 'snapshot-review';
    let activeElement = 'element-review';
    const harness = await createBrowserActionHarness({
      resolver: (input) => {
        if (input.snapshotId !== activeSnapshot || input.elementRef !== activeElement) {
          throw Object.assign(new Error('semantic identity changed'), { code });
        }
        return createCanonicalElementSemantics({ role: 'button', submit: true });
      },
    });
    const approval = await requestReviewApproval(harness);
    if (code === 'snapshot_replaced') activeSnapshot = 'replacement-snapshot';
    else activeElement = 'replacement-element';
    await expect(submit(harness.runtime, command({ id: `resolve-${code}`, idempotencyKey: `resolve-${code}`,
      kind: 'approval.resolve', ownerEpoch: 7, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed', code: 'action_invalidated' });
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('fails approval resumption after an owner epoch restart', async () => {
    const harness = await createBrowserActionHarness();
    const approval = await requestReviewApproval(harness);
    const restarted = await ControlRuntime.create({ ownerEpoch: 8, handlers, journal: createMemoryJournal(),
      surfaces: harness.surfaces, capabilityLeases: harness.capabilityLeases, approvals: harness.approvals });
    await expect(restarted.submit(command({ id: 'resolve-restarted', idempotencyKey: 'resolve-restarted',
      kind: 'approval.resolve', ownerEpoch: 8, payload: { approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest, decision: 'approve' } })))
      .resolves.toMatchObject({ status: 'failed', code: 'approval_denied' });
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('invalidates restart-pending approval receipts once and rehydrates the terminal status', async () => {
    const root = await newJournalRoot('psyche-approval-durability');
    const journal = await ControlJournal.open(root, 7);
    const harness = await createBrowserActionHarness({ journal });
    const approval = await requestReviewApproval(harness);

    await expect(journal.loadOutcome('approval-action')).resolves.toMatchObject({
      status: 'succeeded',
      value: { state: 'approval_required', approvalId: approval.approvalId },
    });

    const restarted = await ControlRuntime.create({
      ownerEpoch: 8,
      handlers,
      journal: harness.journal,
      surfaces: harness.surfaces,
      capabilityLeases: harness.capabilityLeases,
      approvals: harness.approvals,
    });

    expect(restarted.snapshot()).toMatchObject({
      capabilityLeases: [],
      approvals: [expect.objectContaining({
        actionId: 'approval-action',
        status: 'revoked',
      })],
      receipts: [expect.objectContaining({
        actionId: 'approval-action',
        state: 'failed',
        code: 'action_invalidated',
        taskId: 'task-review',
        leaseId: harness.lease.id,
        leaseRevision: harness.lease.revision,
      })],
    });
    expect(restarted.snapshot().receipts).not.toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'approval_required',
    }));
    await expect(journal.loadOutcome('approval-action')).resolves.toMatchObject({
      status: 'failed',
      code: 'action_invalidated',
    });
    await expect(restarted.submit(command({
      id: 'approval-action-retry',
      idempotencyKey: 'approval-action',
      kind: 'browser.action',
      ownerEpoch: 8,
      actor: { id: 'agent-review', kind: 'psyche' },
      payload: {
        taskId: 'task-review',
        leaseId: harness.lease.id,
        leaseRevision: harness.lease.revision,
        tabId: harness.tab.id,
        generation: harness.tab.generation,
        snapshotId: 'snapshot-review',
        action: { kind: 'submit', elementRef: 'element-review' },
      },
    }))).resolves.toMatchObject({ status: 'failed', code: 'action_invalidated' });

    const invalidations = journal.read(0).filter((event) => (
      event.kind === 'command.failed'
      && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.actionId === 'approval-action'
      && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.code === 'action_invalidated'
    ));
    expect(invalidations).toHaveLength(1);

    const eventsAfterFirstRestart = journal.read(0).length;
    const restartedAgain = await ControlRuntime.create({ ownerEpoch: 9, handlers, journal: harness.journal });
    expect(journal.read(0)).toHaveLength(eventsAfterFirstRestart);
    expect(restartedAgain.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'failed',
      code: 'action_invalidated',
    }));
    await expect(journal.loadOutcome('approval-action')).resolves.toMatchObject({
      status: 'failed',
      code: 'action_invalidated',
    });
  });
});
