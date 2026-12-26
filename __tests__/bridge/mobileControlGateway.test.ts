import { describe, expect, it, vi } from 'vitest';

import { WORKSPACE_SNAPSHOT_FIXTURE } from '../../protocol-fixtures/fixtures.js';
import { MobileControlGateway } from '../../src/services/bridge/MobileControlGateway.js';
import {
  MobileInspectionError,
  type MobileInspection,
} from '../../src/services/bridge/mobileInspection.js';
import type { BrowserSnapshot } from '../../src/utils/fileBrowser.js';
import type { ReadonlyWorkspaceSnapshot } from '../../src/workspace/snapshot.js';
import { PaneAction, type ActionResult } from '../../src/actions/types.js';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function context() {
  return {
    deviceScope: 'device-1',
    ownerId: 'owner-1',
    connectionId: 'connection-1',
    sendBinary: () => {
      throw new Error('sendBinary should not be called by workspace.snapshot');
    },
  };
}

describe('MobileControlGateway', () => {
  it('returns the canonical readonly workspace snapshot and sequence', async () => {
    const workspace = deepFreeze(structuredClone(
      WORKSPACE_SNAPSHOT_FIXTURE.workspace,
    )) as ReadonlyWorkspaceSnapshot;
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({ workspace, sequence: 7 }),
    });

    const result = await gateway.handle(
      { type: 'workspace.snapshot', requestId: 'workspace-1' },
      context(),
    );

    expect(result.type).toBe('mobile.workspace.snapshot.result');
    if (result.type !== 'mobile.workspace.snapshot.result') {
      throw new Error(`unexpected result type: ${result.type}`);
    }
    expect(result).toEqual({
      type: 'mobile.workspace.snapshot.result',
      requestId: 'workspace-1',
      sequence: 7,
      workspace,
    });
    expect(result.workspace).toBe(workspace);
    expect(Object.isFrozen(result.workspace)).toBe(true);
    expect(Object.isFrozen(result.workspace.projects[0])).toBe(true);
  });

  it('supports an async workspace snapshot', async () => {
    const workspace = structuredClone(WORKSPACE_SNAPSHOT_FIXTURE.workspace) as ReadonlyWorkspaceSnapshot;
    const gateway = new MobileControlGateway({
      workspaceSnapshot: async () => ({ workspace, sequence: 11 }),
    });

    await expect(gateway.handle(
      { type: 'workspace.snapshot', requestId: 'workspace-async' },
      context(),
    )).resolves.toEqual({
      type: 'mobile.workspace.snapshot.result',
      requestId: 'workspace-async',
      sequence: 11,
      workspace,
    });
  });

  it('rejects nested hello control requests instead of renegotiating', async () => {
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({
        workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
        sequence: 0,
      }),
    });

    await expect(gateway.handle({
      type: 'hello',
      requestId: 'nested-hello',
      payload: {
        clientId: 'ios-1',
        clientName: 'iPhone',
        protocolVersion: 3,
        token: null,
      },
    } as any, context())).rejects.toMatchObject({
      code: 'invalid_control_request',
      requestId: 'nested-hello',
    });
  });

  it('rejects a missing requestId at runtime', async () => {
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({
        workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
        sequence: 0,
      }),
    });

    await expect(gateway.handle(
      { type: 'workspace.snapshot' } as any,
      context(),
    )).rejects.toMatchObject({
      code: 'invalid_control_request',
      requestId: undefined,
    });
  });

  it('rejects unsupported mobile commands with command_not_supported', async () => {
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({
        workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
        sequence: 0,
      }),
    });

    await expect(gateway.handle({
      type: 'panes.attach',
      requestId: 'attach-1',
      id: '%3',
    }, context())).rejects.toMatchObject({
      code: 'command_not_supported',
      requestId: 'attach-1',
    });
  });
});

describe('MobileControlGateway remote actions', () => {
  function actionGateway(executeAction?: (input: {
    paneId: string;
    actionId: PaneAction;
  }) => Promise<ActionResult>) {
    return new MobileControlGateway({
      workspaceSnapshot: () => ({
        workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
        sequence: 1,
      }),
      executeAction,
    });
  }

  it('validates action and pane scope before invoking the live executor', async () => {
    const calls: unknown[] = [];
    const gateway = actionGateway(async (input) => {
      calls.push(input);
      return { type: 'success', message: 'opened' };
    });

    await expect(gateway.handle({
      type: 'actions.start', requestId: 'action-1', paneId: '%3', action: PaneAction.VIEW,
    }, context())).resolves.toEqual({
      type: 'actions.result', requestId: 'action-1', result: { type: 'success', message: 'opened' },
    });
    expect(calls).toEqual([{ paneId: '%3', actionId: PaneAction.VIEW }]);

    await expect(gateway.handle({
      type: 'actions.start', requestId: 'bad-action', paneId: '%3', action: 'shell_escape',
    } as any, context())).rejects.toMatchObject({ code: 'invalid_action' });
    await expect(gateway.handle({
      type: 'actions.start', requestId: 'bad-pane', paneId: '%404', action: PaneAction.VIEW,
    }, context())).rejects.toMatchObject({ code: 'pane_scope_violation' });
    expect(calls).toHaveLength(1);
  });

  it('continues action sessions for their owner and clears them on disconnect', async () => {
    const gateway = actionGateway(async () => ({
      type: 'confirm',
      message: 'Merge?',
      onConfirm: async () => ({ type: 'success', message: 'Merged' }),
    }));
    const started = await gateway.handle({
      type: 'actions.start', requestId: 'action-2', paneId: '%3', action: PaneAction.MERGE,
    }, context());
    expect(started).toMatchObject({ type: 'actions.result', sessionId: expect.any(String) });
    if (started.type !== 'actions.result' || !started.sessionId) throw new Error('missing session');

    await expect(gateway.handle({
      type: 'actions.respond',
      requestId: 'wrong-owner',
      sessionId: started.sessionId,
      response: { type: 'confirm' },
    }, { ...context(), ownerId: 'owner-2' })).rejects.toMatchObject({
      code: 'action_session_not_found',
    });
    await expect(gateway.handle({
      type: 'actions.respond',
      requestId: 'confirmed',
      sessionId: started.sessionId,
      response: { type: 'confirm' },
    }, context())).resolves.toEqual({
      type: 'actions.result',
      requestId: 'confirmed',
      result: { type: 'success', message: 'Merged' },
    });

    const pending = await gateway.handle({
      type: 'actions.start', requestId: 'action-3', paneId: '%3', action: PaneAction.MERGE,
    }, context());
    if (pending.type !== 'actions.result' || !pending.sessionId) throw new Error('missing session');
    gateway.clearOwner('owner-1');
    await expect(gateway.handle({
      type: 'actions.respond',
      requestId: 'cleared',
      sessionId: pending.sessionId,
      response: { type: 'confirm' },
    }, context())).rejects.toMatchObject({ code: 'action_session_not_found' });
  });

  it('revalidates pane scope before continuing and invalidates all sessions on teardown', async () => {
    let workspace = WORKSPACE_SNAPSHOT_FIXTURE.workspace;
    const callback = vi.fn(async () => ({ type: 'success', message: 'mutated' } as ActionResult));
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({ workspace, sequence: 1 }),
      executeAction: async () => ({
        type: 'confirm', message: 'Mutate?', onConfirm: callback,
      }),
    });
    const first = await gateway.handle({
      type: 'actions.start', requestId: 'scoped-start', paneId: '%3', action: PaneAction.MERGE,
    }, context());
    if (first.type !== 'actions.result' || !first.sessionId) throw new Error('missing session');
    workspace = { ...workspace, projects: [] };
    await expect(gateway.handle({
      type: 'actions.respond', requestId: 'stale', sessionId: first.sessionId,
      response: { type: 'confirm' },
    }, context())).rejects.toMatchObject({ code: 'pane_scope_violation' });
    expect(callback).not.toHaveBeenCalled();

    workspace = WORKSPACE_SNAPSHOT_FIXTURE.workspace;
    const second = await gateway.handle({
      type: 'actions.start', requestId: 'teardown-start', paneId: '%3', action: PaneAction.MERGE,
    }, context());
    if (second.type !== 'actions.result' || !second.sessionId) throw new Error('missing session');
    gateway.clearActions();
    await expect(gateway.handle({
      type: 'actions.respond', requestId: 'after-teardown', sessionId: second.sessionId,
      response: { type: 'confirm' },
    }, context())).rejects.toMatchObject({ code: 'action_session_not_found' });
    expect(callback).not.toHaveBeenCalled();
  });
});

describe('MobileControlGateway terminal streams', () => {
  type Frame = { streamId: string; sequence: number; payload: Uint8Array };

  function streamContext(frames: Frame[] = []) {
    return {
      deviceScope: 'device-1',
      ownerId: 'owner-1',
      connectionId: 'connection-1',
      sendBinary: (streamId: string, sequence: number, payload: Uint8Array) => {
        frames.push({ streamId, sequence, payload });
      },
    };
  }

  function streamGateway(overrides: Record<string, unknown> = {}) {
    return new MobileControlGateway({
      workspaceSnapshot: () => ({
        workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
        sequence: 0,
      }),
      attachPane: async () => ({
        streamId: 'stream-1',
        latestSeq: 4,
        hasReplay: true,
        replayMode: 'replace' as const,
      }),
      detachPane: async () => {},
      sendPaneInput: async () => {},
      resizePane: async () => {},
      ...overrides,
    });
  }

  it('returns stream and replay metadata for an attach', async () => {
    const gateway = streamGateway();

    await expect(gateway.handle(
      { type: 'panes.attach', requestId: 'attach-1', id: '%3', sinceSeq: 2 },
      streamContext(),
    )).resolves.toEqual({
      type: 'mobile.panes.attach.result',
      requestId: 'attach-1',
      id: '%3',
      streamId: 'stream-1',
      latestSeq: 4,
      hasReplay: true,
      replayMode: 'replace',
    });
  });

  it('passes the requested resume point through to the host', async () => {
    const seen: Array<number | undefined> = [];
    const gateway = streamGateway({
      attachPane: async (_c: unknown, _p: string, sinceSeq?: number) => {
        seen.push(sinceSeq);
        return { streamId: 's', latestSeq: 0, hasReplay: false, replayMode: 'replace' as const };
      },
    });

    await gateway.handle({ type: 'panes.attach', requestId: 'a', id: '%1', sinceSeq: 9 }, streamContext());
    await gateway.handle({ type: 'panes.attach', requestId: 'b', id: '%1' }, streamContext());

    expect(seen).toEqual([9, undefined]);
  });

  it('rejects a negative resume point rather than resuming from nowhere', async () => {
    const gateway = streamGateway();

    await expect(gateway.handle(
      { type: 'panes.attach', requestId: 'attach-bad', id: '%3', sinceSeq: -1 } as any,
      streamContext(),
    )).rejects.toMatchObject({ code: 'invalid_control_request', requestId: 'attach-bad' });
  });

  it('scopes detach, input, and resize to the requesting connection', async () => {
    const calls: string[] = [];
    const gateway = streamGateway({
      detachPane: async (connectionId: string, streamId: string) => {
        calls.push(`detach:${connectionId}:${streamId}`);
      },
      sendPaneInput: async (connectionId: string, streamId: string, data: Buffer) => {
        calls.push(`input:${connectionId}:${streamId}:${data.toString('utf8')}`);
      },
      resizePane: async (connectionId: string, streamId: string, cols: number, rows: number) => {
        calls.push(`resize:${connectionId}:${streamId}:${cols}x${rows}`);
      },
    });

    await gateway.handle({ type: 'panes.detach', requestId: 'd', streamId: 's1' }, streamContext());
    await gateway.handle({
      type: 'panes.input',
      requestId: 'i',
      streamId: 's1',
      data: Buffer.from('ls\r', 'utf8').toString('base64'),
    }, streamContext());
    await gateway.handle({
      type: 'panes.resize',
      requestId: 'r',
      streamId: 's1',
      cols: 80,
      rows: 24,
    }, streamContext());

    expect(calls).toEqual([
      'detach:connection-1:s1',
      'input:connection-1:s1:ls\r',
      'resize:connection-1:s1:80x24',
    ]);
  });

  it('acknowledges detach, input, and resize only after the host op succeeds', async () => {
    const gateway = streamGateway();

    for (const request of [
      { type: 'panes.detach' as const, requestId: 'd', streamId: 's1' },
      { type: 'panes.input' as const, requestId: 'i', streamId: 's1', data: 'bHM=' },
      { type: 'panes.resize' as const, requestId: 'r', streamId: 's1', cols: 80, rows: 24 },
    ]) {
      await expect(gateway.handle(request, streamContext()))
        .resolves.toEqual({ type: 'ack', requestId: request.requestId, ok: true });
    }
  });

  it('surfaces a failed host operation instead of acknowledging it', async () => {
    const gateway = streamGateway({
      detachPane: async () => {
        throw Object.assign(new Error('unknown stream'), { code: 'no_stream' });
      },
    });

    await expect(gateway.handle(
      { type: 'panes.detach', requestId: 'd', streamId: 'gone' },
      streamContext(),
    )).rejects.toThrow('unknown stream');
  });

  it('rejects malformed base64 input rather than typing mangled bytes', async () => {
    const gateway = streamGateway();

    await expect(gateway.handle(
      { type: 'panes.input', requestId: 'i', streamId: 's1', data: 'not base64!!' },
      streamContext(),
    )).rejects.toMatchObject({ code: 'invalid_input', requestId: 'i' });
  });

  it('rejects a stream id that is missing or blank', async () => {
    const gateway = streamGateway();

    for (const streamId of [undefined, '', '   ']) {
      await expect(gateway.handle(
        { type: 'panes.detach', requestId: 'd', streamId } as any,
        streamContext(),
      )).rejects.toMatchObject({ code: 'invalid_control_request' });
    }
  });

  it('rejects resize dimensions that are not positive integers', async () => {
    const gateway = streamGateway();

    for (const [cols, rows] of [[0, 24], [80, 0], [-1, 24], [80.5, 24], [80, 20_000]]) {
      await expect(gateway.handle(
        { type: 'panes.resize', requestId: 'r', streamId: 's1', cols, rows } as any,
        streamContext(),
      )).rejects.toMatchObject({ code: 'invalid_control_request', requestId: 'r' });
    }
  });

  it('reports terminal commands as unsupported when the host did not wire them', async () => {
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({
        workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
        sequence: 0,
      }),
    });

    for (const request of [
      { type: 'panes.detach' as const, requestId: 'd', streamId: 's1' },
      { type: 'panes.input' as const, requestId: 'i', streamId: 's1', data: 'bHM=' },
      { type: 'panes.resize' as const, requestId: 'r', streamId: 's1', cols: 80, rows: 24 },
    ]) {
      await expect(gateway.handle(request, streamContext()))
        .rejects.toMatchObject({ code: 'command_not_supported' });
    }
  });
});

describe('MobileControlGateway file inspection', () => {
  const snapshot: BrowserSnapshot = {
    rootPath: '/repo',
    files: [{
      path: 'src/index.ts',
      name: 'index.ts',
      parentPath: 'src',
      exists: true,
      changed: true,
      statusCode: ' M',
      statusLabel: 'M',
    }, {
      path: 'src/deleted.ts',
      name: 'deleted.ts',
      parentPath: 'src',
      exists: false,
      changed: true,
      statusCode: ' D',
      statusLabel: 'D',
    }],
  };

  function inspectionGateway(overrides: Partial<MobileInspection> = {}) {
    const inspection: MobileInspection = {
      list: async () => snapshot,
      readFile: async () => ({ text: 'export {};\n', truncated: false }),
      diff: async () => '@@ -1 +1 @@\n-old\n+new',
      ...overrides,
    };
    return {
      gateway: new MobileControlGateway({
        workspaceSnapshot: () => ({
          workspace: WORKSPACE_SNAPSHOT_FIXTURE.workspace,
          sequence: 1,
        }),
        mobileInspection: inspection,
      }),
      inspection,
    };
  }

  it('lists files from the pane worktree and ignores a client-provided root', async () => {
    const roots: string[] = [];
    const { gateway } = inspectionGateway({
      list: async (root) => {
        roots.push(root);
        return snapshot;
      },
    });

    await expect(gateway.handle({
      type: 'files.list',
      requestId: 'list-1',
      paneId: '%3',
      root: '/outside/client-choice',
    } as any, context())).resolves.toEqual({
      type: 'files.list.result',
      requestId: 'list-1',
      paneId: '%3',
      snapshot,
    });
    expect(roots).toEqual(['/repo']);
  });

  it('reads a file selected from the canonical snapshot', async () => {
    const reads: Array<{ root: string; relativePath: string }> = [];
    const { gateway } = inspectionGateway({
      readFile: async (input) => {
        reads.push(input);
        return { text: 'export {};\n', truncated: false };
      },
    });

    await expect(gateway.handle({
      type: 'files.read',
      requestId: 'read-1',
      paneId: '%3',
      path: 'src/index.ts',
    }, context())).resolves.toEqual({
      type: 'files.read.result',
      requestId: 'read-1',
      paneId: '%3',
      path: 'src/index.ts',
      content: 'export {};\n',
      truncated: false,
    });
    expect(reads).toEqual([{ root: '/repo', relativePath: 'src/index.ts' }]);
  });

  it('returns file_deleted without reading an absent tracked file', async () => {
    let reads = 0;
    const { gateway } = inspectionGateway({
      readFile: async () => {
        reads += 1;
        return { text: '', truncated: false };
      },
    });

    await expect(gateway.handle({
      type: 'files.read',
      requestId: 'read-deleted',
      paneId: '%3',
      path: 'src/deleted.ts',
    }, context())).rejects.toMatchObject({
      code: 'file_deleted',
      requestId: 'read-deleted',
    });
    expect(reads).toBe(0);
  });

  it('passes only the canonical snapshot status code to plain diff rendering', async () => {
    const diffs: Array<{ root: string; path: string; statusCode: string }> = [];
    const { gateway } = inspectionGateway({
      diff: async (root, filePath, statusCode) => {
        diffs.push({ root, path: filePath, statusCode });
        return '@@ -1 +1 @@\n-old\n+new';
      },
    });

    await expect(gateway.handle({
      type: 'files.diff',
      requestId: 'diff-1',
      paneId: '%3',
      path: 'src/deleted.ts',
      statusCode: '??',
    } as any, context())).resolves.toEqual({
      type: 'files.diff.result',
      requestId: 'diff-1',
      paneId: '%3',
      path: 'src/deleted.ts',
      diff: '@@ -1 +1 @@\n-old\n+new',
    });
    expect(diffs).toEqual([{ root: '/repo', path: 'src/deleted.ts', statusCode: ' D' }]);
  });

  it('rejects panes without an available published worktree before inspection', async () => {
    let lists = 0;
    const { gateway } = inspectionGateway({
      list: async () => {
        lists += 1;
        return snapshot;
      },
    });

    for (const paneId of ['%404', 'coven:review']) {
      await expect(gateway.handle({
        type: 'files.list',
        requestId: `list-${paneId}`,
        paneId,
      }, context())).rejects.toMatchObject({ code: 'unknown_target' });
    }
    expect(lists).toBe(0);
  });

  it('preserves typed adapter errors and attaches the request id', async () => {
    const { gateway } = inspectionGateway({
      readFile: async () => {
        throw new MobileInspectionError('path_outside_root', 'outside selected worktree');
      },
    });

    await expect(gateway.handle({
      type: 'files.read',
      requestId: 'read-escape',
      paneId: '%3',
      path: 'src/index.ts',
    }, context())).rejects.toMatchObject({
      code: 'path_outside_root',
      requestId: 'read-escape',
    });
  });
});

describe('MobileControlGateway pane mutations', () => {
  const PUBLISHED_PANE = '%3';

  function workspace() {
    return structuredClone(WORKSPACE_SNAPSHOT_FIXTURE.workspace) as ReadonlyWorkspaceSnapshot;
  }

  function projectTarget() {
    const project = workspace().projects[0];
    return { projectId: project.id, cwd: project.root };
  }

  function mutationGateway(overrides: Record<string, unknown> = {}) {
    return new MobileControlGateway({
      workspaceSnapshot: () => ({ workspace: workspace(), sequence: 1 }),
      spawnPane: async () => ({ id: '%99', worktreePath: '/repo/wt', branch: 'feat/x' }),
      killPane: async () => {},
      updatePaneMeta: async () => {},
      ...overrides,
    });
  }

  function spawnRequest(extra: Record<string, unknown> = {}) {
    const { projectId, cwd } = projectTarget();
    return {
      type: 'panes.spawn' as const,
      requestId: 'spawn-1',
      idempotencyKey: 'mobile:spawn:1',
      kind: 'agent' as const,
      projectId,
      cwd,
      ...extra,
    };
  }

  it('runs one execution for a repeated idempotency key and payload', async () => {
    let launches = 0;
    const changes: number[] = [];
    const gateway = mutationGateway({
      spawnPane: async () => {
        launches += 1;
        return { id: '%99' };
      },
      onWorkspaceChanged: () => changes.push(1),
    });

    const first = await gateway.handle(spawnRequest(), context());
    const second = await gateway.handle(
      spawnRequest({ requestId: 'spawn-retry' }),
      context(),
    );

    expect(launches).toBe(1);
    expect(first).toMatchObject({ type: 'panes.spawn.result', id: '%99' });
    expect(second).toMatchObject({ type: 'panes.spawn.result', id: '%99' });
    // A replay changed nothing, so it must not announce a change.
    expect(changes).toHaveLength(1);
  });

  it('refuses the same key with a different payload', async () => {
    const gateway = mutationGateway();
    await gateway.handle(spawnRequest(), context());

    await expect(gateway.handle(
      spawnRequest({ requestId: 'spawn-2', title: 'different' }),
      context(),
    )).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  /** A request from `device`, on a connection of its own unless one is named. */
  function from(device: string, connection = `${device}-connection`) {
    return { ...context(), deviceScope: device, ownerId: connection, connectionId: connection };
  }

  function countingGateway() {
    const state = { launches: 0, changes: 0 };
    const gateway = mutationGateway({
      spawnPane: async () => {
        state.launches += 1;
        return { id: `%${100 + state.launches}` };
      },
      onWorkspaceChanged: () => { state.changes += 1; },
    });
    return { gateway, state };
  }

  it('gives each device its own execution for the same key and payload', async () => {
    const { gateway, state } = countingGateway();

    const first = await gateway.handle(spawnRequest(), from('device-a'));
    const second = await gateway.handle(spawnRequest({ requestId: 'spawn-b' }), from('device-b'));

    expect(state.launches).toBe(2);
    expect(first).toMatchObject({ type: 'panes.spawn.result', id: '%101' });
    // Not the first device's pane, and announced as a change of its own.
    expect(second).toMatchObject({ type: 'panes.spawn.result', id: '%102' });
    expect(state.changes).toBe(2);
  });

  it('does not tell one device that another has used a key', async () => {
    const { gateway, state } = countingGateway();
    await gateway.handle(spawnRequest(), from('device-a'));

    // On a shared map this was refused as idempotency_conflict, which told the
    // second device that the key was taken and with a different launch.
    await expect(gateway.handle(
      spawnRequest({ requestId: 'spawn-b', title: 'different' }),
      from('device-b'),
    )).resolves.toMatchObject({ type: 'panes.spawn.result', id: '%102' });
    expect(state.launches).toBe(2);
  });

  it('still replays for the same device on a new connection', async () => {
    const { gateway, state } = countingGateway();

    const first = await gateway.handle(spawnRequest(), from('device-a', 'connection-1'));
    const retry = await gateway.handle(
      spawnRequest({ requestId: 'spawn-retry' }),
      from('device-a', 'connection-2'),
    );

    expect(state.launches).toBe(1);
    expect(retry).toMatchObject({ id: (first as { id: string }).id });
    expect(state.changes).toBe(1);
  });

  it('still refuses the same device reusing a key for a different launch', async () => {
    const { gateway } = countingGateway();
    await gateway.handle(spawnRequest(), from('device-a', 'connection-1'));

    await expect(gateway.handle(
      spawnRequest({ requestId: 'spawn-2', title: 'different' }),
      from('device-a', 'connection-2'),
    )).rejects.toMatchObject({ code: 'idempotency_conflict', requestId: 'spawn-2' });
  });

  it('joins concurrent spawns from one device and keeps another device apart', async () => {
    let launches = 0;
    const release: Array<() => void> = [];
    const gateway = mutationGateway({
      spawnPane: () => {
        launches += 1;
        const id = `%${100 + launches}`;
        return new Promise((resolve) => release.push(() => resolve({ id })));
      },
    });

    const answers = [
      gateway.handle(spawnRequest({ requestId: 'a-1' }), from('device-a', 'connection-1')),
      gateway.handle(spawnRequest({ requestId: 'a-2' }), from('device-a', 'connection-2')),
      gateway.handle(spawnRequest({ requestId: 'b-1' }), from('device-b')),
    ];
    await vi.waitFor(() => expect(release).toHaveLength(2));
    for (const done of release) done();
    const [a1, a2, b1] = await Promise.all(answers) as Array<{ id: string }>;

    expect(launches).toBe(2);
    expect(a1.id).toBe(a2.id);
    expect(b1.id).not.toBe(a1.id);
  });

  it("keeps one device's remembered key while another device fills its own", async () => {
    const { gateway, state } = countingGateway();
    const first = await gateway.handle(spawnRequest(), from('device-a')) as { id: string };

    for (let i = 0; i < 129; i += 1) {
      await gateway.handle(
        spawnRequest({ requestId: `b-${i}`, idempotencyKey: `device-b:spawn:${i}` }),
        from('device-b'),
      );
    }
    const retry = await gateway.handle(spawnRequest({ requestId: 'a-retry' }), from('device-a'));

    // The other device's 129 spawns did not push this key out and force a
    // second pane for a retry.
    expect(retry).toMatchObject({ id: first.id });
    expect(state.launches).toBe(130);
  });

  it('remembers at most 128 keys for one device', async () => {
    const { gateway, state } = countingGateway();
    for (let i = 0; i < 129; i += 1) {
      await gateway.handle(
        spawnRequest({ requestId: `a-${i}`, idempotencyKey: `spawn:${i}` }),
        from('device-a'),
      );
    }

    await gateway.handle(spawnRequest({ requestId: 'newest', idempotencyKey: 'spawn:128' }), from('device-a'));
    expect(state.launches).toBe(129);
    await gateway.handle(spawnRequest({ requestId: 'oldest', idempotencyKey: 'spawn:0' }), from('device-a'));
    expect(state.launches).toBe(130);
  });

  it('remembers keys for 64 devices and drops the one that spawned least recently', async () => {
    const { gateway, state } = countingGateway();
    // `device-busy` is the older of the two, so dropping by age of first use
    // would drop it. It keeps spawning, so by last use `device-idle` goes.
    await gateway.handle(spawnRequest(), from('device-busy'));
    await gateway.handle(spawnRequest(), from('device-idle'));
    for (let i = 0; i < 62; i += 1) {
      await gateway.handle(spawnRequest(), from(`device-${i}`));
      await gateway.handle(spawnRequest({ requestId: 'again' }), from('device-busy'));
    }
    expect(state.launches).toBe(64);

    // Exactly 64 devices: all are still remembered.
    await gateway.handle(spawnRequest({ requestId: 'idle-retry' }), from('device-idle'));
    expect(state.launches).toBe(64);
    await gateway.handle(spawnRequest({ requestId: 'again' }), from('device-busy'));

    // A 65th pushes out the one that spawned least recently, which is now device-0.
    await gateway.handle(spawnRequest(), from('device-new'));
    expect(state.launches).toBe(65);
    await gateway.handle(spawnRequest({ requestId: 'busy-retry' }), from('device-busy'));
    await gateway.handle(spawnRequest({ requestId: 'idle-retry-2' }), from('device-idle'));
    expect(state.launches).toBe(65);
    await gateway.handle(spawnRequest({ requestId: 'zero-retry' }), from('device-0'));
    expect(state.launches).toBe(66);
  });

  it('removes only its own entry when a spawn fails after the device was forgotten', async () => {
    let launches = 0;
    const settle: Array<{ resolve: (id: string) => void; reject: (error: Error) => void }> = [];
    const gateway = mutationGateway({
      spawnPane: () => {
        launches += 1;
        return new Promise((resolve, reject) => {
          settle.push({ resolve: (id) => resolve({ id }), reject });
        });
      },
    });

    const first = gateway.handle(spawnRequest({ requestId: 'first' }), from('device-a'));
    await vi.waitFor(() => expect(settle).toHaveLength(1));
    gateway.forgetDevice('device-a');
    const second = gateway.handle(spawnRequest({ requestId: 'second' }), from('device-a'));
    await vi.waitFor(() => expect(settle).toHaveLength(2));

    settle[0].reject(new Error('first launch failed'));
    await expect(first).rejects.toThrow('first launch failed');
    // The failed first launch must not take the second one's entry with it.
    const third = gateway.handle(spawnRequest({ requestId: 'third' }), from('device-a'));
    settle[1].resolve('%202');

    await expect(second).resolves.toMatchObject({ id: '%202' });
    await expect(third).resolves.toMatchObject({ id: '%202' });
    expect(launches).toBe(2);
  });

  it('gives back the place of a device whose only spawn failed', async () => {
    let launches = 0;
    let fail = false;
    const gateway = mutationGateway({
      spawnPane: async () => {
        launches += 1;
        await Promise.resolve();
        if (fail) throw new Error('launch failed');
        return { id: `%${500 + launches}` };
      },
    });
    for (let i = 0; i < 63; i += 1) await gateway.handle(spawnRequest(), from(`device-${i}`));
    fail = true;
    await expect(gateway.handle(spawnRequest(), from('device-failing'))).rejects.toThrow('launch failed');
    fail = false;
    expect(launches).toBe(64);

    // The failed device keeps no empty entry, so a 64th device still fits and
    // the idlest one, device-0, keeps its key.
    await gateway.handle(spawnRequest(), from('device-new'));
    await gateway.handle(spawnRequest({ requestId: 'zero-retry' }), from('device-0'));
    expect(launches).toBe(65);
  });

  it('remembers nothing for a spawn whose executor throws at once', async () => {
    let available = false;
    let launches = 0;
    const gateway = mutationGateway({
      spawnPane: () => {
        if (!available) throw new Error('no executor yet');
        launches += 1;
        return Promise.resolve({ id: `%${300 + launches}` });
      },
    });
    await gateway.handle(spawnRequest(), from('device-first')).catch(() => undefined);
    available = true;
    await gateway.handle(spawnRequest(), from('device-first'));
    for (let i = 0; i < 63; i += 1) await gateway.handle(spawnRequest(), from(`device-${i}`));
    available = false;

    // A device whose spawn cannot even start takes no one's place...
    await expect(gateway.handle(spawnRequest(), from('device-failing'))).rejects.toThrow('no executor yet');
    available = true;
    await gateway.handle(spawnRequest({ requestId: 'retry' }), from('device-first'));
    expect(launches).toBe(64);
    // ...and can retry the key.
    await gateway.handle(spawnRequest({ requestId: 'retry' }), from('device-failing'));
    expect(launches).toBe(65);
  });

  it('tells long keys apart and replays them like any other', async () => {
    const { gateway, state } = countingGateway();
    const long = 'k'.repeat(200_000);

    const first = await gateway.handle(spawnRequest({ idempotencyKey: `${long}a` }), from('device-a')) as { id: string };
    await gateway.handle(spawnRequest({ idempotencyKey: `${long}b` }), from('device-a'));
    const retry = await gateway.handle(
      spawnRequest({ requestId: 'retry', idempotencyKey: `${long}a` }),
      from('device-a'),
    );

    expect(state.launches).toBe(2);
    expect(retry).toMatchObject({ id: first.id });
    await expect(gateway.handle(
      spawnRequest({ requestId: 'other', idempotencyKey: `${long}a`, title: 'different' }),
      from('device-a'),
    )).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('forgets the keys of a device it is told to forget, and no other', async () => {
    const { gateway, state } = countingGateway();
    await gateway.handle(spawnRequest(), from('device-a'));
    await gateway.handle(spawnRequest(), from('device-b'));

    gateway.forgetDevice('device-a');
    await gateway.handle(spawnRequest({ requestId: 'b-retry' }), from('device-b'));
    expect(state.launches).toBe(2);
    await gateway.handle(spawnRequest({ requestId: 'a-retry' }), from('device-a'));
    expect(state.launches).toBe(3);
  });

  it('refuses a spawn that names no device rather than sharing one set of keys', async () => {
    const { gateway, state } = countingGateway();

    await expect(gateway.handle(spawnRequest(), { ...context(), deviceScope: '' }))
      .rejects.toThrow('no device scope');
    expect(state.launches).toBe(0);
  });

  it('lets a failed spawn be retried with the same key', async () => {
    let attempts = 0;
    const gateway = mutationGateway({
      spawnPane: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('worktree busy');
        return { id: '%100' };
      },
    });

    await expect(gateway.handle(spawnRequest(), context())).rejects.toThrow('worktree busy');
    await expect(gateway.handle(spawnRequest(), context()))
      .resolves.toMatchObject({ type: 'panes.spawn.result', id: '%100' });
    expect(attempts).toBe(2);
  });

  it('rejects a launch target the workspace does not publish', async () => {
    const gateway = mutationGateway();

    await expect(gateway.handle(
      spawnRequest({ projectId: 'nope' }),
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });

    await expect(gateway.handle(
      spawnRequest({ cwd: '/somewhere/else' }),
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });
  });

  it('does not mutate when the target is out of scope', async () => {
    let launches = 0;
    const gateway = mutationGateway({
      spawnPane: async () => {
        launches += 1;
        return { id: '%99' };
      },
    });

    await expect(gateway.handle(
      spawnRequest({ projectId: 'nope' }),
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });

    expect(launches).toBe(0);
  });

  it('kills a published pane and announces the change', async () => {
    const killed: string[] = [];
    const changes: number[] = [];
    const gateway = mutationGateway({
      killPane: async (paneId: string) => { killed.push(paneId); },
      onWorkspaceChanged: () => changes.push(1),
    });

    await expect(gateway.handle(
      { type: 'panes.kill', requestId: 'kill-1', id: PUBLISHED_PANE },
      context(),
    )).resolves.toEqual({ type: 'ack', requestId: 'kill-1', ok: true });

    expect(killed).toEqual([PUBLISHED_PANE]);
    expect(changes).toHaveLength(1);
  });

  it('refuses to kill a pane the workspace does not publish', async () => {
    const killed: string[] = [];
    const gateway = mutationGateway({
      killPane: async (paneId: string) => { killed.push(paneId); },
    });

    await expect(gateway.handle(
      { type: 'panes.kill', requestId: 'kill-1', id: '%404' },
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });

    expect(killed).toEqual([]);
  });

  it('refuses mutations for a tmux-looking id published only by a Coven session', async () => {
    const covenWorkspace = structuredClone(WORKSPACE_SNAPSHOT_FIXTURE.workspace);
    covenWorkspace.projects[0].worktrees[1].panes[0].id = '%10';
    covenWorkspace.projects[0].worktrees[1].panes[0].kind = 'coven-session';
    const killed: string[] = [];
    const updated: string[] = [];
    const gateway = mutationGateway({
      workspaceSnapshot: () => ({ workspace: covenWorkspace, sequence: 1 }),
      killPane: async (paneId: string) => { killed.push(paneId); },
      updatePaneMeta: async (paneId: string) => { updated.push(paneId); },
    });

    await expect(gateway.handle(
      { type: 'panes.kill', requestId: 'kill-coven', id: '%10' },
      context(),
    )).rejects.toMatchObject({
      code: 'unknown_target',
      message: 'pane is not a tmux-backed published pane',
    });
    await expect(gateway.handle(
      { type: 'panes.meta', requestId: 'meta-coven', id: '%10', title: 'Renamed' },
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });

    expect(killed).toEqual([]);
    expect(updated).toEqual([]);
  });

  it('updates pane metadata and announces the change', async () => {
    const updates: Array<{ paneId: string; meta: unknown }> = [];
    const gateway = mutationGateway({
      updatePaneMeta: async (paneId: string, meta: unknown) => {
        updates.push({ paneId, meta });
      },
    });

    await expect(gateway.handle(
      { type: 'panes.meta', requestId: 'meta-1', id: PUBLISHED_PANE, title: 'Renamed' },
      context(),
    )).resolves.toEqual({ type: 'ack', requestId: 'meta-1', ok: true });

    expect(updates).toEqual([
      { paneId: PUBLISHED_PANE, meta: { title: 'Renamed', agent: undefined } },
    ]);
  });

  it('refuses a metadata request that changes nothing', async () => {
    const gateway = mutationGateway();

    await expect(gateway.handle(
      { type: 'panes.meta', requestId: 'meta-1', id: PUBLISHED_PANE },
      context(),
    )).rejects.toMatchObject({ code: 'invalid_control_request' });
  });

  it('reports mutations as unsupported when the host did not wire them', async () => {
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({ workspace: workspace(), sequence: 1 }),
    });

    for (const request of [
      spawnRequest(),
      { type: 'panes.kill' as const, requestId: 'k', id: PUBLISHED_PANE },
      { type: 'panes.meta' as const, requestId: 'm', id: PUBLISHED_PANE, title: 'x' },
    ]) {
      await expect(gateway.handle(request as any, context()))
        .rejects.toMatchObject({ code: 'command_not_supported' });
    }
  });
});

describe('MobileControlGateway ritual launch', () => {
  function workspace() {
    return structuredClone(WORKSPACE_SNAPSHOT_FIXTURE.workspace) as ReadonlyWorkspaceSnapshot;
  }

  function ritualGateway(overrides: Record<string, unknown> = {}) {
    return new MobileControlGateway({
      workspaceSnapshot: () => ({ workspace: workspace(), sequence: 1 }),
      launchRitual: async () => {},
      ...overrides,
    });
  }

  function launchRequest(extra: Record<string, unknown> = {}) {
    return {
      type: 'rituals.launch' as const,
      requestId: 'ritual-1',
      projectId: workspace().projects[0].id,
      ritualId: 'review-stack',
      ...extra,
    };
  }

  it('launches a ritual in a published project and announces the change', async () => {
    const calls: Array<[string, string, Record<string, string>]> = [];
    const changes: number[] = [];
    const gateway = ritualGateway({
      launchRitual: async (projectId: string, ritualId: string, params: Record<string, string>) => {
        calls.push([projectId, ritualId, params]);
      },
      onWorkspaceChanged: () => changes.push(1),
    });

    await expect(gateway.handle(
      launchRequest({ params: { branch: 'main' } }),
      context(),
    )).resolves.toEqual({ type: 'ack', requestId: 'ritual-1', ok: true });

    expect(calls).toEqual([[workspace().projects[0].id, 'review-stack', { branch: 'main' }]]);
    expect(changes).toHaveLength(1);
  });

  it('defaults absent params to an empty set rather than undefined', async () => {
    let seen: unknown;
    const gateway = ritualGateway({
      launchRitual: async (_p: string, _r: string, params: unknown) => { seen = params; },
    });

    await gateway.handle(launchRequest(), context());

    expect(seen).toEqual({});
  });

  it('refuses a project the workspace does not publish, without launching', async () => {
    let launches = 0;
    const gateway = ritualGateway({
      launchRitual: async () => { launches += 1; },
    });

    await expect(gateway.handle(
      launchRequest({ projectId: 'nope' }),
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });

    expect(launches).toBe(0);
  });

  it('refuses a ritual the project did not publish, without launching', async () => {
    let launches = 0;
    const gateway = ritualGateway({
      launchRitual: async () => { launches += 1; },
    });

    await expect(gateway.handle(
      launchRequest({ ritualId: 'private-unpublished-ritual' }),
      context(),
    )).rejects.toMatchObject({ code: 'unknown_target' });

    expect(launches).toBe(0);
  });

  it('refuses a ritual from a stale publication, without launching', async () => {
    const currentWorkspace = workspace();
    const currentProject = currentWorkspace.projects[0];
    if (!currentProject) throw new Error('fixture must publish a project');
    const staleWorkspace: ReadonlyWorkspaceSnapshot = {
      ...currentWorkspace,
      projects: [{
        ...currentProject,
        rituals: {
          ...currentProject.rituals,
          state: 'stale',
        },
      }, ...currentWorkspace.projects.slice(1)],
    };
    let launches = 0;
    const gateway = ritualGateway({
      workspaceSnapshot: () => ({ workspace: staleWorkspace, sequence: 1 }),
      launchRitual: async () => { launches += 1; },
    });

    await expect(gateway.handle(launchRequest(), context()))
      .rejects.toMatchObject({ code: 'unknown_target' });

    expect(launches).toBe(0);
  });

  it('refuses params that are not strings rather than coercing them', async () => {
    const gateway = ritualGateway();

    for (const params of [{ n: 1 }, { b: true }, ['a'], { nested: { x: 'y' } }]) {
      await expect(gateway.handle(
        launchRequest({ params }) as any,
        context(),
      )).rejects.toMatchObject({ code: 'invalid_control_request' });
    }
  });

  it('requires a ritual id', async () => {
    const gateway = ritualGateway();

    await expect(gateway.handle(
      launchRequest({ ritualId: '' }) as any,
      context(),
    )).rejects.toMatchObject({ code: 'invalid_control_request' });
  });

  it('reports an unregistered launcher as unsupported', async () => {
    const gateway = new MobileControlGateway({
      workspaceSnapshot: () => ({ workspace: workspace(), sequence: 1 }),
    });

    await expect(gateway.handle(launchRequest(), context()))
      .rejects.toMatchObject({ code: 'command_not_supported' });
  });
});
