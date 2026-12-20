import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlRuntime } from '../../src/control/runtime.js';
import type { ControlTaskCredentialReference } from '../../src/control/credentials.js';
import { SurfaceRegistry } from '../../src/control/surfaces.js';
import type { ControlCommand } from '../../src/control/types.js';
import {
  handlers,
  command,
  createMemoryJournal,
  submit,
  createBrowserActionHarness,
  requestReviewApproval,
  resetHandlers,
} from './fixtures.js';

describe('ControlRuntime', () => {
  beforeEach(resetHandlers);
  it('fails closed when an agent targets an unknown surface', async () => {
    const runtime = await ControlRuntime.create({
      ownerEpoch: 4,
      handlers,
      journal: createMemoryJournal(),
    });

    await expect(submit(runtime, command({
      kind: 'pane.observe',
      actor: { id: 'psyche-1', kind: 'psyche' },
      payload: {
        taskId: 'task-1', leaseId: 'lease-1', leaseRevision: 1,
        paneId: 'pane-1', generation: 1,
      },
    }))).resolves.toMatchObject({
      status: 'failed',
      code: 'action_validation_failed',
    });
    for (const handler of Object.values(handlers)) {
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it('stores and journals a redacted terminal receipt for initial validation failure', async () => {
    const journal = createMemoryJournal();
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal });
    await expect(submit(runtime, command({
      id: 'missing-resource-action', idempotencyKey: 'missing-resource-action', kind: 'browser.action',
      ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' }, payload: {
        taskId: 'task-1', leaseId: 'missing-secret-lease', leaseRevision: 1,
        tabId: 'missing-tab', generation: 9, action: { kind: 'reload' },
      },
    }))).resolves.toMatchObject({ status: 'failed', code: 'action_validation_failed' });
    expect(runtime.snapshot().receipts).toMatchObject([{
      actionId: 'missing-resource-action', state: 'failed', code: 'action_validation_failed',
    }]);
    const terminal = journal.read().at(-1);
    expect(terminal).toMatchObject({
      kind: 'command.failed',
      payload: {
        commandId: 'missing-resource-action', idempotencyKey: 'missing-resource-action',
        receipt: { actionId: 'missing-resource-action', state: 'failed', code: 'action_validation_failed' },
      },
    });
    expect(JSON.stringify(terminal)).not.toContain('missing-secret-lease');
  });

  it('retains exact task-owned receipts beyond the bounded journal status scan', async () => {
    const harness = await createBrowserActionHarness();
    handlers.actOnBrowser = vi.fn(async () => ({ secret: 'returned-only-to-caller' }));
    await submit(harness.runtime, command({
      id: 'action-alpha', idempotencyKey: 'action-alpha', kind: 'browser.action', ownerEpoch: 7,
      actor: { id: harness.actorId, kind: 'psyche' }, payload: {
        taskId: harness.taskId, leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, action: { kind: 'reload' },
      },
    }));
    const alphaReceipt = harness.runtime.snapshot().receipts.find(
      (receipt) => receipt.actionId === 'action-alpha',
    );
    expect(alphaReceipt).toBeDefined();

    for (let index = 0; index < 1_001; index += 1) {
      await harness.journal.append('unrelated.event', { index });
    }

    expect(harness.runtime.receiptForTask('action-alpha', harness.taskId)).toEqual(alphaReceipt);
    expect(harness.runtime.receiptForTask('action-alpha', 'task-beta')).toBeUndefined();
    expect(harness.runtime.receiptForTask('missing-action', harness.taskId)).toBeUndefined();
    expect(harness.runtime.receipt('action-alpha')).toEqual(alphaReceipt);
    expect(JSON.stringify(alphaReceipt)).not.toContain('returned-only-to-caller');
  });

  it('refreshes receipt retention order and replaces ownership on action ID collisions', async () => {
    const harness = await createBrowserActionHarness({ taskId: 'task-alpha', actorId: 'agent-alpha' });
    handlers.actOnBrowser = vi.fn(async () => ({ ok: true }));
    const act = async (
      actionId: string,
      idempotencyKey: string,
      actorId = harness.actorId,
      taskId = harness.taskId,
      lease = harness.lease,
    ) => submit(harness.runtime, command({
      id: actionId, idempotencyKey, kind: 'browser.action', ownerEpoch: 7,
      actor: { id: actorId, kind: 'psyche' }, payload: {
        taskId, leaseId: lease.id, leaseRevision: lease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation, action: { kind: 'reload' },
      },
    }));

    await act('action-alpha', 'action-alpha:first');
    for (let index = 1; index < 1_000; index += 1) {
      await act(`action-${index}`, `action-${index}`);
    }
    await act('action-alpha', 'action-alpha:refresh');
    await act('action-newest', 'action-newest');

    expect(harness.runtime.receipt('action-1')).toBeUndefined();
    expect(harness.runtime.receiptForTask('action-alpha', 'task-alpha')).toBeDefined();
    expect(harness.runtime.snapshot().receipts.at(-2)?.actionId).toBe('action-alpha');

    const betaGrant = await submit(harness.runtime, command({
      id: 'grant-beta', idempotencyKey: 'grant-beta', kind: 'lease.grant', ownerEpoch: 7,
      payload: {
        requestId: 'request-beta', actorId: 'agent-beta', taskId: 'task-beta', ttlMs: 60_000,
        grants: [{
          target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
          capabilities: ['browser.history'],
        }],
      },
    }));
    const betaLease = (betaGrant as { value: { lease: { id: string; revision: number } } }).value.lease;
    await act('action-alpha', 'action-alpha:beta', 'agent-beta', 'task-beta', betaLease);

    expect(harness.runtime.receiptForTask('action-alpha', 'task-alpha')).toBeUndefined();
    expect(harness.runtime.receiptForTask('action-alpha', 'task-beta')).toEqual(
      harness.runtime.receipt('action-alpha'),
    );
    expect(harness.runtime.snapshot().receipts.at(-1)).toEqual(harness.runtime.receipt('action-alpha'));
  });

  it('stamps task-bound validation failures with exact subject ownership and omits unprovable lease metadata', async () => {
    const subject: ControlTaskCredentialReference = {
      taskBinding: { taskId: 'task-review', subjectId: 'subject-review' },
      principalId: 'task-subject:subject-review',
    };
    const harness = await createBrowserActionHarness({
      actorId: subject.principalId,
      taskId: subject.taskBinding.taskId,
      readActiveTaskCredential: async (taskId) => (
        taskId === subject.taskBinding.taskId ? subject : null
      ),
    });
    const renewed = harness.capabilityLeases.grant({
      requestId: 'test-request:grant-review',
      actorId: subject.principalId,
      taskId: subject.taskBinding.taskId,
      grantedBy: 'human-1',
      ttlMs: 60_000,
      grants: [{
        target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
        capabilities: ['browser.interact', 'browser.history', 'browser.script'],
      }],
    });

    await expect(submit(harness.runtime, command({
      id: 'stale-revision-action',
      idempotencyKey: 'stale-revision-action',
      kind: 'browser.action',
      ownerEpoch: 7,
      actor: { id: subject.principalId, kind: 'psyche' },
      payload: {
        taskId: subject.taskBinding.taskId,
        leaseId: harness.lease.id,
        leaseRevision: harness.lease.revision,
        tabId: harness.tab.id,
        generation: harness.tab.generation,
        action: { kind: 'reload' },
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'action_validation_failed' });
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'stale-revision-action',
      state: 'failed',
      code: 'action_validation_failed',
      taskId: subject.taskBinding.taskId,
      actorId: subject.principalId,
      leaseId: renewed.id,
      leaseRevision: renewed.revision,
    }));

    await submit(harness.runtime, command({
      id: 'replace-resource',
      idempotencyKey: 'replace-resource',
      kind: 'provider.resource.upsert',
      ownerEpoch: 7,
      actor: { id: 'human-1', kind: 'human' },
      payload: { resource: { ...harness.tab, webviewLabel: 'replacement' } },
    }) as ControlCommand);

    await expect(submit(harness.runtime, command({
      id: 'replaced-generation-action',
      idempotencyKey: 'replaced-generation-action',
      kind: 'browser.action',
      ownerEpoch: 7,
      actor: { id: subject.principalId, kind: 'psyche' },
      payload: {
        taskId: subject.taskBinding.taskId,
        leaseId: renewed.id,
        leaseRevision: renewed.revision,
        tabId: harness.tab.id,
        generation: harness.tab.generation,
        action: { kind: 'reload' },
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'action_validation_failed' });
    const replacedReceipt = harness.runtime.snapshot().receipts.find((receipt) => (
      receipt.actionId === 'replaced-generation-action'
    ));
    expect(replacedReceipt).toMatchObject({
      actionId: 'replaced-generation-action',
      state: 'failed',
      code: 'action_validation_failed',
      taskId: subject.taskBinding.taskId,
      actorId: subject.principalId,
    });
    expect(replacedReceipt).not.toHaveProperty('leaseId');
    expect(replacedReceipt).not.toHaveProperty('leaseRevision');
  });

  it('stores a terminal receipt when an existing resource has no matching lease', async () => {
    const surfaces = new SurfaceRegistry();
    const tab = surfaces.upsertBrowserTab({ id: 'unleased-tab', projectRoot: '/repo', worktreeRoot: '/repo',
      providerId: 'provider', webviewLabel: 'unleased', url: 'https://example.test', title: 'Unleased',
      loading: false, viewport: { width: 800, height: 600 } });
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal(), surfaces });
    await expect(submit(runtime, command({ id: 'missing-lease-action', idempotencyKey: 'missing-lease-action',
      kind: 'browser.action', ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' }, payload: {
        taskId: 'task-1', leaseId: 'missing-lease', leaseRevision: 1, tabId: tab.id,
        generation: tab.generation, action: { kind: 'reload' },
      } }))).resolves.toMatchObject({ status: 'failed', code: 'action_validation_failed' });
    expect(runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'missing-lease-action', state: 'failed', code: 'action_validation_failed',
    }));
  });

  it('stores trusted task and lease ownership on authorized receipts and journal metadata', async () => {
    const harness = await createBrowserActionHarness();
    await requestReviewApproval(harness);

    expect(harness.runtime.snapshot().approvals).toEqual([expect.objectContaining({
      actionId: 'approval-action',
      taskId: 'task-review',
      actorId: 'agent-review',
      leaseId: harness.lease.id,
      leaseRevision: harness.lease.revision,
    })]);
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'approval_required',
      taskId: 'task-review',
      actorId: 'agent-review',
      leaseId: harness.lease.id,
      leaseRevision: harness.lease.revision,
    }));
    expect(harness.journal.read()).toContainEqual(expect.objectContaining({
      kind: 'approval.requested',
      payload: expect.objectContaining({
        commandId: 'approval-action',
        taskId: 'task-review',
        actorId: 'agent-review',
        leaseId: harness.lease.id,
        leaseRevision: harness.lease.revision,
      }),
    }));
    expect(harness.journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.succeeded',
      payload: expect.objectContaining({
        commandId: 'approval-action',
        idempotencyKey: 'approval-action',
        receipt: expect.objectContaining({
          actionId: 'approval-action',
          taskId: 'task-review',
          leaseId: harness.lease.id,
          leaseRevision: harness.lease.revision,
        }),
      }),
    }));
  });

  it('invalidates stale task-subject leases and approvals and lets the replacement subject obtain fresh authority', async () => {
    const originalSubject: ControlTaskCredentialReference = {
      taskBinding: { taskId: 'task-review', subjectId: 'subject-one' },
      principalId: 'task-subject:subject-one',
    };
    let activeSubject: ControlTaskCredentialReference | null = originalSubject;
    const harness = await createBrowserActionHarness({
      actorId: originalSubject.principalId,
      taskId: originalSubject.taskBinding.taskId,
      readActiveTaskCredential: async (taskId) => (
        taskId === originalSubject.taskBinding.taskId ? activeSubject : null
      ),
    });
    const approval = await requestReviewApproval(harness);

    const replacementSubject: ControlTaskCredentialReference = {
      taskBinding: { taskId: 'task-review', subjectId: 'subject-two' },
      principalId: 'task-subject:subject-two',
    };
    activeSubject = replacementSubject;

    await expect(submit(harness.runtime, command({
      id: 'resolve-stale-subject',
      idempotencyKey: 'resolve-stale-subject',
      kind: 'approval.resolve',
      ownerEpoch: 7,
      payload: {
        approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest,
        decision: 'approve',
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'task_subject_inactive' });
    expect(harness.runtime.snapshot().approvals).toEqual([expect.objectContaining({
      id: approval.approvalId,
      actionId: 'approval-action',
      status: 'revoked',
    })]);
    expect(harness.runtime.snapshot().capabilityLeases).toEqual([]);
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'failed',
      code: 'action_invalidated',
    }));

    await expect(submit(harness.runtime, command({
      id: 'stale-request',
      idempotencyKey: 'stale-request',
      kind: 'lease.request',
      ownerEpoch: 7,
      actor: { id: originalSubject.principalId, kind: 'psyche' },
      payload: {
        taskId: originalSubject.taskBinding.taskId,
        ttlMs: 60_000,
        grants: [{
          target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
          capabilities: ['browser.interact'],
        }],
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'task_subject_inactive' });

    const replacementRequestId = 'replacement-request';
    await expect(submit(harness.runtime, command({
      id: replacementRequestId,
      idempotencyKey: replacementRequestId,
      kind: 'lease.request',
      ownerEpoch: 7,
      actor: { id: replacementSubject.principalId, kind: 'psyche' },
      payload: {
        taskId: replacementSubject.taskBinding.taskId,
        ttlMs: 60_000,
        grants: [{
          target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
          capabilities: ['browser.history'],
        }],
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded', value: { requestId: replacementRequestId } });

    const granted = await submit(harness.runtime, command({
      id: 'replacement-grant',
      idempotencyKey: 'replacement-grant',
      kind: 'lease.grant',
      ownerEpoch: 7,
      payload: { requestId: replacementRequestId },
    }) as ControlCommand);
    expect(granted).toMatchObject({ status: 'succeeded' });
    const replacementLease = (granted as { value: { lease: { id: string; revision: number } } }).value.lease;

    await expect(submit(harness.runtime, command({
      id: 'replacement-action',
      idempotencyKey: 'replacement-action',
      kind: 'browser.action',
      ownerEpoch: 7,
      actor: { id: replacementSubject.principalId, kind: 'psyche' },
      payload: {
        taskId: replacementSubject.taskBinding.taskId,
        leaseId: replacementLease.id,
        leaseRevision: replacementLease.revision,
        tabId: harness.tab.id,
        generation: harness.tab.generation,
        action: { kind: 'reload' },
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('invalidates an expired approval during snapshot prune and keeps the terminal receipt stable after subject rotation', async () => {
    let now = new Date('2026-08-12T12:00:00.000Z');
    const originalSubject: ControlTaskCredentialReference = {
      taskBinding: { taskId: 'task-review', subjectId: 'subject-one' },
      principalId: 'task-subject:subject-one',
    };
    let activeSubject: ControlTaskCredentialReference | null = originalSubject;
    const harness = await createBrowserActionHarness({
      actorId: originalSubject.principalId,
      taskId: originalSubject.taskBinding.taskId,
      clock: () => now,
      leaseTtlMs: 60_000,
      readActiveTaskCredential: async (taskId) => (
        taskId === originalSubject.taskBinding.taskId ? activeSubject : null
      ),
    });
    const approval = await requestReviewApproval(harness);

    now = new Date('2026-08-12T12:01:01.000Z');
    const pruned = harness.runtime.snapshot();
    expect(pruned.capabilityLeases).toEqual([]);
    expect(pruned.approvals).toEqual([expect.objectContaining({
      id: approval.approvalId,
      actionId: 'approval-action',
      status: 'revoked',
      taskId: originalSubject.taskBinding.taskId,
      actorId: originalSubject.principalId,
      leaseId: harness.lease.id,
      leaseRevision: harness.lease.revision,
    })]);
    expect(pruned.receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'failed',
      code: 'action_invalidated',
      taskId: originalSubject.taskBinding.taskId,
      actorId: originalSubject.principalId,
      leaseId: harness.lease.id,
      leaseRevision: harness.lease.revision,
    }));
    expect(pruned.receipts).not.toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'approval_required',
    }));
    await vi.waitFor(() => expect(harness.journal.read()).toContainEqual(expect.objectContaining({
      kind: 'command.failed',
      payload: expect.objectContaining({
        commandId: 'approval-action',
        idempotencyKey: 'approval-action',
        receipt: expect.objectContaining({
          actionId: 'approval-action',
          code: 'action_invalidated',
          taskId: originalSubject.taskBinding.taskId,
          actorId: originalSubject.principalId,
          leaseId: harness.lease.id,
          leaseRevision: harness.lease.revision,
        }),
      }),
    })));
    const invalidationsAfterPrune = harness.journal.read().filter((event) => (
      event.kind === 'command.failed'
      && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.actionId === 'approval-action'
      && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.code === 'action_invalidated'
    ));
    expect(invalidationsAfterPrune).toHaveLength(1);

    activeSubject = {
      taskBinding: { taskId: 'task-review', subjectId: 'subject-two' },
      principalId: 'task-subject:subject-two',
    };
    await expect(submit(harness.runtime, command({
      id: 'post-expiry-stale-request',
      idempotencyKey: 'post-expiry-stale-request',
      kind: 'lease.request',
      ownerEpoch: 7,
      actor: { id: originalSubject.principalId, kind: 'psyche' },
      payload: {
        taskId: originalSubject.taskBinding.taskId,
        ttlMs: 60_000,
        grants: [{
          target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
          capabilities: ['browser.inspect'],
        }],
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'task_subject_inactive' });

    expect(harness.runtime.snapshot().approvals).toEqual([expect.objectContaining({
      id: approval.approvalId,
      status: 'revoked',
    })]);
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'failed',
      code: 'action_invalidated',
    }));
    const journalCountAfterRotation = harness.journal.read().length;
    const invalidationsAfterRotation = harness.journal.read().filter((event) => (
      event.kind === 'command.failed'
      && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.actionId === 'approval-action'
      && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.code === 'action_invalidated'
    ));
    expect(invalidationsAfterRotation).toHaveLength(1);
    const repeatedCleanup = harness.runtime.snapshot();
    expect(repeatedCleanup.receipts).not.toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'approval_required',
    }));
    expect(harness.journal.read()).toHaveLength(journalCountAfterRotation);
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('deduplicates approval invalidation when resolve races expiry cleanup', async () => {
    let now = new Date('2026-08-12T12:00:00.000Z');
    const subject: ControlTaskCredentialReference = {
      taskBinding: { taskId: 'task-review', subjectId: 'subject-one' },
      principalId: 'task-subject:subject-one',
    };
    let gateResolveChecks = false;
    let credentialReads = 0;
    let releaseCredential!: () => void;
    const credentialGate = new Promise<ControlTaskCredentialReference | null>((resolve) => {
      releaseCredential = () => resolve(subject);
    });
    const harness = await createBrowserActionHarness({
      actorId: subject.principalId,
      taskId: subject.taskBinding.taskId,
      clock: () => now,
      leaseTtlMs: 60_000,
      readActiveTaskCredential: async (taskId) => {
        if (taskId !== subject.taskBinding.taskId) return null;
        if (!gateResolveChecks) return subject;
        credentialReads += 1;
        return credentialGate;
      },
    });
    const approval = await requestReviewApproval(harness);

    gateResolveChecks = true;
    const resolvePromise = submit(harness.runtime, command({
      id: 'resolve-expiry-race',
      idempotencyKey: 'resolve-expiry-race',
      kind: 'approval.resolve',
      ownerEpoch: 7,
      payload: {
        approvalId: approval.approvalId,
        payloadDigest: approval.payloadDigest,
        decision: 'approve',
      },
    }) as ControlCommand);
    await vi.waitFor(() => expect(credentialReads).toBeGreaterThan(0));

    now = new Date('2026-08-12T12:01:01.000Z');
    expect(harness.runtime.snapshot().capabilityLeases).toEqual([]);

    releaseCredential();
    await expect(resolvePromise).resolves.toMatchObject({ status: 'failed' });
    await vi.waitFor(() => {
      const invalidations = harness.journal.read().filter((event) => (
        event.kind === 'command.failed'
        && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.actionId === 'approval-action'
        && (event.payload.receipt as { actionId?: string; code?: string } | undefined)?.code === 'action_invalidated'
      ));
      expect(invalidations).toHaveLength(1);
    });
    expect(harness.runtime.snapshot().approvals).toEqual([expect.objectContaining({
      id: approval.approvalId,
      status: 'revoked',
    })]);
    expect(harness.runtime.snapshot().receipts).toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'failed',
      code: 'action_invalidated',
    }));
    expect(harness.runtime.snapshot().receipts).not.toContainEqual(expect.objectContaining({
      actionId: 'approval-action',
      state: 'approval_required',
    }));
    expect(handlers.actOnBrowser).not.toHaveBeenCalled();
  });

  it('revokes automation before accepting human input', async () => {
    const runtime = await ControlRuntime.create({
      ownerEpoch: 4,
      handlers,
      journal: createMemoryJournal(),
    });
    const delegated = runtime.leases.delegate('%3', 'psyche-1', 'task-1', 60_000);
    await submit(runtime, command());
    await submit(runtime, command({
      id: 'cmd-input',
      idempotencyKey: 'idem-input',
      kind: 'pane.input',
      payload: {
        paneId: '%3',
        dataBase64: Buffer.from('status').toString('base64'),
        leaseRevision: delegated.revision + 1,
      },
    }));
    expect(handlers.sendInput).toHaveBeenCalledTimes(1);
    expect(() => runtime.leases.assertAutomation('%3', 'psyche-1', delegated.revision))
      .toThrow('lease revision mismatch');
  });

  it('journals human delegation to a task-bound Psyche actor', async () => {
    const journal = createMemoryJournal();
    const runtime = await ControlRuntime.create({ ownerEpoch: 4, handlers, journal });
    const outcome = await submit(runtime, command({
      kind: 'pane.delegate',
      payload: {
        paneId: '%3',
        automationActorId: 'psyche-1',
        taskId: 'task-1',
        ttlMs: 60_000,
      },
    }));
    expect(outcome).toMatchObject({
      status: 'succeeded',
      value: { actorId: 'psyche-1', taskId: 'task-1', revision: 1 },
    });
    expect(journal.read().map((event) => event.kind)).toContain('lease.delegated');
  });
});
