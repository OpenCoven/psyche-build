import { afterEach, vi } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { ControlRuntime, type ControlHandlers, type RuntimeJournal } from '../../src/control/runtime.js';
import { ApprovalStore } from '../../src/control/approvals.js';
import { CapabilityLeaseStore } from '../../src/control/capabilityLeases.js';
import type { ControlTaskCredentialReference } from '../../src/control/credentials.js';
import { ControlJournal } from '../../src/control/journal.js';
import { createCanonicalElementSemantics } from '../../src/control/policy.js';
import { SurfaceRegistry } from '../../src/control/surfaces.js';
import { canonicalizeProjectRoot } from '../../src/control/projectIdentity.js';
import type { ControlCommand } from '../../src/control/types.js';

export const handlers: ControlHandlers = {
  executeOrchestration: vi.fn(),
  spawnPane: vi.fn(),
  sendPrompt: vi.fn(),
  interruptPane: vi.fn(),
  sendInput: vi.fn(),
  openTerminal: vi.fn(),
  resizePane: vi.fn(),
  focusPane: vi.fn(),
  killPane: vi.fn(),
  respawnPane: vi.fn(),
  openConflictPane: vi.fn(),
  updatePaneOption: vi.fn(),
  updatePaneMeta: vi.fn(),
  launchRitual: vi.fn(),
  launchCovenSession: vi.fn(),
  openCovenSession: vi.fn(),
  runCovenDesktopAction: vi.fn(),
  executeCovenCapability: vi.fn(),
  observePane: vi.fn(),
  actOnPane: vi.fn(),
  inspectBrowser: vi.fn(),
  actOnBrowser: vi.fn(),
  runBrowserScript: vi.fn(),
};

export function resetHandlers() {
  vi.clearAllMocks();
  handlers.sendPrompt = vi.fn();
  handlers.observePane = vi.fn();
  handlers.actOnPane = vi.fn();
  handlers.inspectBrowser = vi.fn();
  handlers.actOnBrowser = vi.fn();
  handlers.runBrowserScript = vi.fn();
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

export function command(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cmd-1',
    idempotencyKey: 'idem-1',
    kind: 'pane.takeover',
    projectRoot: '/repo',
    actor: { id: 'human-1', kind: 'human' },
    ownerEpoch: 4,
    createdAt: '2026-08-03T20:00:00.000Z',
    payload: { paneId: '%3' },
    ...overrides,
  } as const;
}

export function openTerminalCommand(idempotencyKey: string, id = `cmd-${idempotencyKey}`): ControlCommand {
  return command({
    id,
    idempotencyKey,
    kind: 'pane.terminal.open',
    payload: { cwd: '/repo', title: 'durable-idempotency-test' },
  }) as ControlCommand;
}

export async function newJournalRoot(prefix: string): Promise<string> {
  const root = path.join(process.cwd(), '.test-artifacts', `${prefix}-${randomUUID()}`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  roots.push(root);
  return root;
}

export async function longProjectRoot(prefix: string): Promise<string> {
  let root = await newJournalRoot(prefix);
  while (Buffer.byteLength(root, 'utf8') <= 256) root = path.join(root, 'é'.repeat(30));
  await mkdir(root, { recursive: true });
  return canonicalizeProjectRoot(root);
}

export async function appendCompactionPressure(journal: ControlJournal, prefix: string): Promise<void> {
  for (let index = 0; index < 1_001; index += 1) {
    await journal.append('unrelated.event', { id: `${prefix}-${index}` });
  }
}

export function storedOutcomePath(root: string, idempotencyKey: string): string {
  return path.join(
    root,
    '.psyche',
    'runtime',
    'outcomes',
    createHash('sha256').update(idempotencyKey, 'utf8').digest('hex'),
  );
}

export function createMemoryJournal() {
  const events: Array<{ sequence: number; kind: string; payload: Record<string, unknown> }> = [];
  return {
    append: vi.fn(async (kind: string, payload: Record<string, unknown>) => {
      const event = { sequence: events.length + 1, kind, payload };
      events.push(event);
      return event;
    }),
    read: () => [...events],
    findByIdempotencyKey: (key: string) =>
      [...events].reverse().find((event) => event.payload.idempotencyKey === key),
    recoverNonterminalCommands: vi.fn(
      async (): Promise<Array<{ sequence: number; kind: string; payload: Record<string, unknown> }>> => [],
    ),
  };
}

export function providerUpsertCommand(idempotencyKey: string): ControlCommand {
  return command({
    id: `provider-${idempotencyKey}`,
    idempotencyKey,
    kind: 'provider.resource.upsert',
    ownerEpoch: 7,
    actor: { id: 'human-1', kind: 'human' },
    payload: {
      resource: {
        id: 'provider-tab',
        projectRoot: '/repo',
        worktreeRoot: '/repo',
        providerId: 'provider',
        webviewLabel: 'Provider Tab',
        url: 'https://example.test',
        title: 'Example',
        loading: false,
        viewport: { width: 800, height: 600 },
      },
    },
  }) as ControlCommand;
}

export function ritualLaunchCommand(idempotencyKey: string, id = `ritual-${idempotencyKey}`): ControlCommand {
  return command({
    id,
    idempotencyKey,
    kind: 'ritual.launch',
    ownerEpoch: 4,
    payload: { projectId: 'project-1', ritualId: idempotencyKey, params: {} },
  }) as ControlCommand;
}

export async function submit(runtime: ControlRuntime, input: ControlCommand) {
  if (input.kind !== 'lease.grant' || !('grants' in input.payload)) {
    return runtime.submit(input);
  }
  const legacy = input.payload as unknown as {
    actorId: string;
    taskId: string;
    ttlMs: number;
    grants: Extract<ControlCommand, { kind: 'lease.request' }>['payload']['grants'];
  };
  const requestId = `test-request:${input.id}`;
  await runtime.submit({
    ...input,
    id: requestId,
    idempotencyKey: requestId,
    kind: 'lease.request',
    actor: { id: legacy.actorId, kind: 'psyche' },
    payload: { taskId: legacy.taskId, ttlMs: legacy.ttlMs, grants: legacy.grants },
  });
  return runtime.submit({ ...input, payload: { requestId } });
}

type BrowserActionHarnessOptions = {
  resolver?: (input: { snapshotId: string; elementRef: string }) => ReturnType<typeof createCanonicalElementSemantics>;
  actOnBrowser?: ControlHandlers['actOnBrowser'];
  runBrowserScript?: ControlHandlers['runBrowserScript'];
  actorId?: string;
  taskId?: string;
  clock?: () => Date;
  leaseTtlMs?: number;
  readActiveTaskCredential?: (taskId: string) => Promise<ControlTaskCredentialReference | null>;
};

type MemoryRuntimeJournal = ReturnType<typeof createMemoryJournal>;
type BrowserActionHarness<TJournal extends RuntimeJournal> = {
  runtime: ControlRuntime;
  journal: TJournal;
  surfaces: SurfaceRegistry;
  capabilityLeases: CapabilityLeaseStore;
  approvals: ApprovalStore;
  tab: ReturnType<SurfaceRegistry['upsertBrowserTab']>;
  lease: { id: string; revision: number };
  actorId: string;
  taskId: string;
};

export async function createBrowserActionHarness(
  options?: BrowserActionHarnessOptions,
): Promise<BrowserActionHarness<MemoryRuntimeJournal>>;
export async function createBrowserActionHarness<TJournal extends RuntimeJournal>(
  options: BrowserActionHarnessOptions & { journal: TJournal },
): Promise<BrowserActionHarness<TJournal>>;
export async function createBrowserActionHarness<TJournal extends RuntimeJournal>(
  options: BrowserActionHarnessOptions & { journal?: TJournal } = {},
) {
  return createBrowserActionHarnessWithJournal(options);
}

async function createBrowserActionHarnessWithJournal<TJournal extends RuntimeJournal>(
  options: BrowserActionHarnessOptions & { journal?: TJournal } = {},
) {
  const journal = (options.journal ?? createMemoryJournal()) as TJournal | MemoryRuntimeJournal;
  const surfaces = new SurfaceRegistry();
  const actorId = options.actorId ?? 'agent-review';
  const taskId = options.taskId ?? 'task-review';
  const clock = options.clock ?? (() => new Date('2026-08-12T12:00:00.000Z'));
  const tab = surfaces.upsertBrowserTab({
    id: 'tab-review', projectRoot: '/repo', worktreeRoot: '/repo', providerId: 'provider-review',
    webviewLabel: 'review', url: 'https://example.test', title: 'Example', loading: false,
    viewport: { width: 800, height: 600 },
  });
  const capabilityLeases = new CapabilityLeaseStore(clock, 7);
  let approvalId = 0;
  const approvals = new ApprovalStore(
    clock,
    () => `approval-review-${++approvalId}`,
  );
  if (options.actOnBrowser) handlers.actOnBrowser = options.actOnBrowser;
  if (options.runBrowserScript) handlers.runBrowserScript = options.runBrowserScript;
  const runtime = await ControlRuntime.create({
    ownerEpoch: 7, handlers, journal, surfaces, capabilityLeases, approvals,
    readActiveTaskCredential: options.readActiveTaskCredential,
    resolveBrowserElementSemantics: options.resolver
      ?? (() => createCanonicalElementSemantics({ role: 'button', submit: true })),
  });
  const grant = await submit(runtime, command({
    id: 'grant-review', idempotencyKey: 'grant-review', kind: 'lease.grant', ownerEpoch: 7,
    payload: { requestId: 'request-review', actorId, taskId, ttlMs: options.leaseTtlMs ?? 60_000,
      grants: [{ target: { kind: 'browser_tab', id: tab.id, generation: tab.generation },
        capabilities: ['browser.interact', 'browser.history', 'browser.script'] }] },
  }));
  const lease = (grant as { value: { lease: { id: string; revision: number } } }).value.lease;
  return { runtime, journal, surfaces, capabilityLeases, approvals, tab, lease, actorId, taskId };
}

export function browserScriptCommand(
  harness: Awaited<ReturnType<typeof createBrowserActionHarness>>,
  id: string,
  source: string,
) {
  return command({
    id, idempotencyKey: id, kind: 'browser.script', ownerEpoch: 7,
    actor: { id: harness.actorId, kind: 'psyche' }, payload: {
      taskId: harness.taskId, leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
      tabId: harness.tab.id, generation: harness.tab.generation, source,
    },
  }) as unknown as Extract<ControlCommand, { kind: 'browser.script' }>;
}

export async function requestReviewApproval(harness: Awaited<ReturnType<typeof createBrowserActionHarness>>) {
  const outcome = await submit(harness.runtime, command({
    id: 'approval-action', idempotencyKey: 'approval-action', kind: 'browser.action', ownerEpoch: 7,
    actor: { id: harness.actorId, kind: 'psyche' }, payload: {
      taskId: harness.taskId, leaseId: harness.lease.id, leaseRevision: harness.lease.revision,
      tabId: harness.tab.id, generation: harness.tab.generation, snapshotId: 'snapshot-review',
      action: { kind: 'submit', elementRef: 'element-review' },
    },
  }));
  return (outcome as { value: { approvalId: string; payloadDigest: string } }).value;
}
