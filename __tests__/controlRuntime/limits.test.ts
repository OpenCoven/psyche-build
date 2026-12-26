import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlRuntime } from '../../src/control/runtime.js';
import type { ControlCommand } from '../../src/control/types.js';
import {
  handlers,
  command,
  longProjectRoot,
  createMemoryJournal,
  submit,
  createBrowserActionHarness,
  resetHandlers,
} from './fixtures.js';

describe('ControlRuntime', () => {
  beforeEach(resetHandlers);
  it('bounds pending commands before retaining another unresolved execution', async () => {
    handlers.launchRitual = vi.fn(() => new Promise<never>(() => undefined));
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    for (let index = 0; index < 256; index += 1) {
      void runtime.submit(command({
        id: `pending-${index}`, idempotencyKey: `pending-${index}`,
        kind: 'ritual.launch', ownerEpoch: 7,
        payload: { projectId: 'project-1', ritualId: `ritual-${index}`, params: {} },
      }));
    }

    await expect(runtime.submit(command({
      id: 'pending-overflow', idempotencyKey: 'pending-overflow',
      kind: 'ritual.launch', ownerEpoch: 7,
      payload: { projectId: 'project-1', ritualId: 'ritual-overflow', params: {} },
    }))).resolves.toMatchObject({ status: 'rejected', code: 'runtime_busy' });
  });

  it('bounds queued effects per resource and recovers capacity after draining', async () => {
    const harness = await createBrowserActionHarness();
    const grant = await submit(harness.runtime, command({
      id: 'grant-inspection', idempotencyKey: 'grant-inspection', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'request-inspection', actorId: 'agent-review', taskId: 'task-review', ttlMs: 60_000,
        grants: [{ target: { kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation },
          capabilities: ['browser.inspect'] }] },
    }));
    const inspectionLease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
    const release = harness.runtime.blockResourceQueue({
      kind: 'browser_tab', id: harness.tab.id, generation: harness.tab.generation,
    });
    const actions = Array.from({ length: 64 }, (_, index) =>
      harness.runtime.submit(command({
        id: `inspect-${index}`, idempotencyKey: `inspect-${index}`,
        kind: 'browser.inspect', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
          taskId: 'task-review', leaseId: inspectionLease.id, leaseRevision: inspectionLease.revision,
          tabId: harness.tab.id, generation: harness.tab.generation,
        },
      })),
    );
    const overflow = harness.runtime.submit(command({
      id: 'inspect-overflow', idempotencyKey: 'inspect-overflow',
      kind: 'browser.inspect', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: inspectionLease.id, leaseRevision: inspectionLease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
      },
    }));

    await expect(overflow).resolves.toMatchObject({ status: 'failed', code: 'queue_full' });
    release();
    await expect(Promise.all(actions)).resolves.toHaveLength(64);
    await expect(harness.runtime.submit(command({
      id: 'inspect-after-drain', idempotencyKey: 'inspect-after-drain',
      kind: 'browser.inspect', ownerEpoch: 7, actor: { id: 'agent-review', kind: 'psyche' }, payload: {
        taskId: 'task-review', leaseId: inspectionLease.id, leaseRevision: inspectionLease.revision,
        tabId: harness.tab.id, generation: harness.tab.generation,
      },
    }))).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('rejects grants for missing generations and non-canonical project targets', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    await expect(submit(runtime, command({
      id: 'bad-surface', idempotencyKey: 'bad-surface', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'r1', actorId: 'a', taskId: 't', ttlMs: 1,
        grants: [{ target: { kind: 'pane', id: 'missing', generation: 9 }, capabilities: ['pane.input'] }] },
    }))).resolves.toMatchObject({ status: 'failed', code: 'resource_missing' });
    await expect(submit(runtime, command({
      id: 'bad-project', idempotencyKey: 'bad-project', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'r2', actorId: 'a', taskId: 't', ttlMs: 1,
        grants: [{ target: { kind: 'project', id: '/other' }, capabilities: ['pane.create'] }] },
    }))).resolves.toMatchObject({ status: 'failed', code: 'capability_denied' });
  });

  it('grants only an exact pending request once', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    await expect(submit(runtime, command({
      id: 'missing-grant', idempotencyKey: 'missing-grant', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'missing-request' },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_missing' });

    await expect(submit(runtime, command({
      id: 'request-exact', idempotencyKey: 'request-exact', kind: 'lease.request', ownerEpoch: 7,
      actor: { id: 'agent-exact', kind: 'psyche' }, payload: {
        taskId: 'task-exact', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }],
      },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded' });

    const granted = await runtime.submit(command({
      id: 'grant-exact', idempotencyKey: 'grant-exact', kind: 'lease.grant', ownerEpoch: 7,
      payload: {
        requestId: 'request-exact', actorId: 'attacker', taskId: 'forged', ttlMs: 999_999,
        grants: [{ target: { kind: 'project', id: '/other' }, capabilities: ['pane.create'] }],
      },
    }) as ControlCommand);
    expect(granted).toMatchObject({ status: 'succeeded', value: { lease: {
      actorId: 'agent-exact', taskId: 'task-exact',
      grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }],
    } } });
    await expect(submit(runtime, command({
      id: 'grant-exact-again', idempotencyKey: 'grant-exact-again', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'request-exact' },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_consumed' });
    expect(runtime.snapshot().capabilityLeases).toHaveLength(1);
  });

  it.each([
    ['128-byte root', `/${'x'.repeat(127)}`],
    ['129-byte root', `/${'x'.repeat(128)}`],
    ['multibyte root', `/${'é'.repeat(64)}`],
  ])('requests and grants pane creation for the exact %s', async (_label, projectRoot) => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    await expect(runtime.submit(command({
      id: 'root-request', idempotencyKey: 'root-request', kind: 'lease.request', ownerEpoch: 7,
      projectRoot, actor: { id: 'agent-root', kind: 'psyche' },
      payload: { taskId: 'task-root', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: projectRoot }, capabilities: ['pane.create'] }] },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded' });
    await expect(runtime.submit(command({
      id: 'root-grant', idempotencyKey: 'root-grant', kind: 'lease.grant', ownerEpoch: 7,
      projectRoot, payload: { requestId: 'root-request' },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded', value: { lease: {
      actorId: 'agent-root', taskId: 'task-root',
      grants: [{ target: { kind: 'project', id: projectRoot }, capabilities: ['pane.create'] }],
    } } });
  });

  it.each(['request ID', 'actor ID', 'task ID', 'pane ID', 'browser ID', 'mismatched project ID'])
  ('retains UTF-8 byte bounds for %s with a long project root', async (field) => {
    const projectRoot = await longProjectRoot('lease-bounds');
    const oversized = 'é'.repeat(65);
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const input = command({
      id: field === 'request ID' ? oversized : 'bounded-root-request',
      idempotencyKey: 'bounded-root-request', kind: 'lease.request', ownerEpoch: 7, projectRoot,
      actor: { id: field === 'actor ID' ? oversized : 'agent-root', kind: 'psyche' },
      payload: { taskId: field === 'task ID' ? oversized : 'task-root', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: projectRoot }, capabilities: ['pane.create'] },
          ...(['pane ID', 'browser ID', 'mismatched project ID'].includes(field)
            ? [{ target: { kind: field === 'pane ID' ? 'pane' : field === 'browser ID' ? 'browser_tab' : 'project',
              id: oversized }, capabilities: ['pane.create'] }] : [])] },
    }) as ControlCommand;
    await expect(runtime.submit(input)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_too_large' });
    expect(runtime.snapshot().leaseRequests).toEqual([]);
    expect(runtime.snapshot().capabilityLeases).toEqual([]);
  });

  it.each([
    ['different project', '/other-project', ['pane.create']],
    ['different project capability', null, ['browser.script']],
  ])('does not grant a long-root request for %s', async (_label, targetId, capabilities) => {
    const projectRoot = await longProjectRoot('lease-scope');
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    await expect(runtime.submit(command({
      id: 'scope-request', idempotencyKey: 'scope-request', kind: 'lease.request', ownerEpoch: 7,
      projectRoot, actor: { id: 'agent-root', kind: 'psyche' },
      payload: { taskId: 'task-root', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: targetId ?? projectRoot }, capabilities }] },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded' });
    await expect(runtime.submit(command({
      id: 'scope-grant', idempotencyKey: 'scope-grant', kind: 'lease.grant', ownerEpoch: 7,
      projectRoot, payload: { requestId: 'scope-request' },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'capability_denied' });
    expect(runtime.snapshot().capabilityLeases).toEqual([]);
  });

  it('rejects hidden lease authority beyond the operator display bounds', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const grants = Array.from({ length: 33 }, (_, index) => ({
      target: index < 32
        ? { kind: 'project' as const, id: '/repo' }
        : { kind: 'project' as const, id: '/dangerous-overflow' },
      capabilities: ['pane.create' as const],
    }));
    await expect(submit(runtime, command({
      id: 'oversized-request', idempotencyKey: 'oversized-request', kind: 'lease.request', ownerEpoch: 7,
      actor: { id: 'agent-bounded', kind: 'psyche' },
      payload: { taskId: 'task-bounded', ttlMs: 60_000, grants },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_too_large' });
    expect(runtime.snapshot().leaseRequests).toEqual([]);
    await expect(runtime.submit(command({
      id: 'oversized-grant', idempotencyKey: 'oversized-grant', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'oversized-request' },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_missing' });
    expect(runtime.snapshot().capabilityLeases).toEqual([]);
  });

  it.each([
    ['capability count', {
      taskId: 'task-bounded',
      grants: [{
        target: { kind: 'project' as const, id: '/repo' },
        capabilities: Array.from({ length: 13 }, () => 'pane.create' as const),
      }],
    }],
    ['request text', {
      taskId: 't'.repeat(129),
      grants: [{
        target: { kind: 'project' as const, id: '/repo' },
        capabilities: ['pane.create' as const],
      }],
    }],
    ['capability text', {
      taskId: 'task-bounded',
      grants: [{
        target: { kind: 'project' as const, id: '/repo' },
        capabilities: [`pane.${'x'.repeat(65)}` as 'pane.create'],
      }],
    }],
  ])('rejects a lease request beyond the %s bound', async (_case, payload) => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    await expect(runtime.submit(command({
      id: `bounded-${_case}`, idempotencyKey: `bounded-${_case}`, kind: 'lease.request', ownerEpoch: 7,
      actor: { id: 'agent-bounded', kind: 'psyche' },
      payload: { ttlMs: 60_000, ...payload },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_too_large' });
    expect(runtime.snapshot().leaseRequests).toEqual([]);
  });

  it('never replaces an existing lease request ID under a new idempotency key', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const original = command({
      id: 'immutable-request', idempotencyKey: 'immutable-request-v1', kind: 'lease.request', ownerEpoch: 7,
      actor: { id: 'agent-original', kind: 'psyche' }, payload: {
        taskId: 'task-original', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }],
      },
    }) as ControlCommand;
    const first = await runtime.submit(original);
    expect(first).toMatchObject({ status: 'succeeded' });
    await expect(runtime.submit(original)).resolves.toEqual(first);
    await expect(runtime.submit({
      ...original,
      idempotencyKey: 'immutable-request-v2',
      payload: {
        taskId: 'task-widened', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: '/other' }, capabilities: ['pane.create'] }],
      },
    } as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_conflict' });
    expect(runtime.snapshot().leaseRequests).toMatchObject([{
      id: 'immutable-request', actorId: 'agent-original', taskId: 'task-original', status: 'pending',
      grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }],
    }]);

    const granted = await runtime.submit(command({
      id: 'immutable-grant', idempotencyKey: 'immutable-grant', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'immutable-request' },
    }) as ControlCommand);
    expect(granted).toMatchObject({ status: 'succeeded', value: { lease: {
      actorId: 'agent-original', taskId: 'task-original',
      grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }],
    } } });
    await expect(runtime.submit({
      ...original,
      idempotencyKey: 'immutable-request-after-grant',
    })).resolves.toMatchObject({ status: 'failed', code: 'lease_request_conflict' });
  });

  it('bounds live pending requests while retaining recent collision identities', async () => {
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const request = (id: string, taskId = `task-${id}`) => command({
      id, idempotencyKey: `idem-${id}`, kind: 'lease.request', ownerEpoch: 7,
      actor: { id: `agent-${id}`, kind: 'psyche' }, payload: {
        taskId, ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }],
      },
    }) as ControlCommand;
    const retained = request('retained');
    const retainedOutcome = await runtime.submit(retained);
    for (let index = 1; index < 100; index += 1) {
      await runtime.submit(request(`request-${index}`));
    }

    await expect(runtime.submit(request('request-101')))
      .resolves.toMatchObject({ status: 'failed', code: 'lease_request_capacity' });
    await expect(runtime.submit(retained)).resolves.toEqual(retainedOutcome);
    await expect(runtime.submit({
      ...retained,
      idempotencyKey: 'retained-widened',
      payload: {
        taskId: 'task-widened', ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: '/other' }, capabilities: ['pane.create'] }],
      },
    } as ControlCommand)).resolves.toMatchObject({ status: 'failed', code: 'lease_request_conflict' });

    const beforeGrant = runtime.snapshot();
    expect(beforeGrant.leaseRequests).toHaveLength(100);
    expect(beforeGrant.leaseRequests).toContainEqual(expect.objectContaining({
      id: 'retained', taskId: 'task-retained', status: 'pending',
    }));
    expect(beforeGrant.leaseRequests).toContainEqual(expect.objectContaining({
      id: 'request-99', status: 'pending',
    }));
    await expect(runtime.submit(command({
      id: 'grant-retained', idempotencyKey: 'grant-retained', kind: 'lease.grant', ownerEpoch: 7,
      payload: { requestId: 'retained' },
    }) as ControlCommand)).resolves.toMatchObject({ status: 'succeeded' });
    expect(runtime.snapshot()).toMatchObject({
      leaseRequests: expect.not.arrayContaining([expect.objectContaining({ id: 'retained' })]),
      capabilityLeases: [expect.objectContaining({ requestId: 'retained', actorId: 'agent-retained' })],
    });
    await expect(runtime.submit(request('request-102')))
      .resolves.toMatchObject({ status: 'succeeded' });
    expect(runtime.snapshot().leaseRequests).toHaveLength(100);
    await expect(runtime.submit({
      ...retained,
      idempotencyKey: 'retained-after-terminal',
    })).resolves.toMatchObject({ status: 'failed', code: 'lease_request_conflict' });
  });

  it('requires a project pane-create lease before orchestration execution', async () => {
    handlers.executeOrchestration = vi.fn(async () => ({ ok: true }));
    const runtime = await ControlRuntime.create({ ownerEpoch: 7, handlers, journal: createMemoryJournal() });
    const request = { taskId: 'task-orchestration', projectRoot: '/repo', prompt: 'test',
      lanes: [{ id: 'one', mode: 'terminal' as const }] };
    await expect(submit(runtime, command({ id: 'unleased-orchestration', idempotencyKey: 'unleased-orchestration',
      kind: 'orchestration.execute', ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' },
      payload: { request, taskId: request.taskId, leaseId: 'missing', leaseRevision: 1 } })))
      .resolves.toMatchObject({ status: 'failed', code: 'lease_missing' });
    expect(handlers.executeOrchestration).not.toHaveBeenCalled();

    const granted = await submit(runtime, command({ id: 'grant-orchestration', idempotencyKey: 'grant-orchestration',
      kind: 'lease.grant', ownerEpoch: 7, payload: { requestId: 'request-orchestration', actorId: 'agent-1',
        taskId: request.taskId, ttlMs: 60_000,
        grants: [{ target: { kind: 'project', id: '/repo' }, capabilities: ['pane.create'] }] } }));
    const lease = (granted as { value: { lease: { id: string; revision: number } } }).value.lease;
    await expect(submit(runtime, command({ id: 'leased-orchestration', idempotencyKey: 'leased-orchestration',
      kind: 'orchestration.execute', ownerEpoch: 7, actor: { id: 'agent-1', kind: 'psyche' },
      payload: { request, taskId: request.taskId, leaseId: lease.id, leaseRevision: lease.revision } })))
      .resolves.toMatchObject({ status: 'succeeded' });
    expect(handlers.executeOrchestration).toHaveBeenCalledOnce();
  });
});
