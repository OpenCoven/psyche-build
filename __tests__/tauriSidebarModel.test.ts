import { describe, expect, it } from 'vitest';

import {
  SIDEBAR_ACTIVE_WINDOW_MS,
  SIDEBAR_FILTERS,
  buildSidebarProjectModel,
  deriveCovenSidebarStatus,
  deriveLocalSidebarStatus,
  flattenSidebarSearchResults,
  localSidebarSelectionKey,
  matchTextRanges,
  normalizeSidebarFilter,
  sidebarSelectionKey,
  sidebarTailIsWorking,
} from '../native/desktop/psyche-build-tauri/web/sessions/sidebar-model.mjs';

const baseProject = {
  id: 'psyche',
  name: 'PSYCHE-BUILD',
  root: '/repo/psyche-build',
  collapsed: false,
  selectedWorktreePath: '/repo/psyche-build-wt',
  worktrees: [{
    path: '/repo/psyche-build-wt',
    branch: 'feat/web-pane-attention',
    collapsed: false,
    dirty: true,
    missing: false,
  }],
};

function localSession(id: string, values: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    kind: 'shell',
    status: 'running',
    worktreePath: '/repo/psyche-build-wt',
    ...values,
  };
}

function covenSession(id: string, values: Record<string, unknown> = {}) {
  return {
    id,
    title: id,
    harness: 'Coven',
    status: 'running',
    cwd: '/repo/psyche-build-wt',
    projectRoot: '/repo/psyche-build',
    // Psyche only surfaces sessions it owns, which it proves with this label.
    // Without it the sidebar model filters every fixture out and the Agents
    // category disappears. Overridable via values for the negative cases.
    labels: ['source:psyche-build'],
    ...values,
  };
}

function rowIds(result: ReturnType<typeof buildSidebarProjectModel>) {
  return result.rows.map((row) => row.id);
}

function rowTitlesById(result: ReturnType<typeof buildSidebarProjectModel>) {
  return Object.fromEntries(
    result.rows.map((row) => [row.id, row.title] as const),
  );
}

describe('Tauri sidebar model', () => {
  it('exports the supported filters and activity window', () => {
    expect(SIDEBAR_FILTERS).toEqual(['all', 'agents', 'shells', 'active', 'attention']);
    expect(SIDEBAR_ACTIVE_WINDOW_MS).toBe(8_000);
  });

  it('derives local status with exact precedence, labels, and icons', () => {
    expect(deriveLocalSidebarStatus({
      status: 'exited',
      needsAttention: true,
      spawning: true,
      isWorking: true,
      lastOutputAt: 9_999,
    }, 10_000)).toEqual({
      key: 'exited',
      label: 'EXITED',
      icon: '×',
      tooltip: 'Exited — process has ended',
    });
    expect(deriveLocalSidebarStatus({
      status: 'running',
      needsAttention: true,
      spawning: true,
      isWorking: true,
      lastOutputAt: 9_999,
    }, 10_000)).toEqual({
      key: 'attention',
      label: 'REPLY',
      icon: '!',
      tooltip: 'Attention — waiting for your response',
    });
    expect(deriveLocalSidebarStatus({
      status: 'running',
      spawning: true,
      lastOutputAt: 9_999,
    }, 10_000)).toEqual({
      key: 'busy',
      label: 'BUSY',
      icon: '↻',
      tooltip: 'Busy — process is starting or actively working',
    });
    expect(deriveLocalSidebarStatus({
      status: 'starting',
      needsAttention: false,
      lastOutputAt: 9_999,
    }, 10_000)).toEqual({
      key: 'busy',
      label: 'BUSY',
      icon: '↻',
      tooltip: 'Busy — process is starting or actively working',
    });
    expect(deriveLocalSidebarStatus({
      status: 'running',
      isWorking: true,
      lastOutputAt: 1_000,
    }, 10_000)).toEqual({
      key: 'busy',
      label: 'BUSY',
      icon: '↻',
      tooltip: 'Busy — process is starting or actively working',
    });
    expect(deriveLocalSidebarStatus({
      status: 'running',
      tail: '⠹ compiling…',
      lastOutputAt: 1_000,
    }, 10_000)).toEqual({
      key: 'idle',
      label: 'IDLE',
      icon: '–',
      tooltip: 'Idle — process is alive and ready for input',
    });
    expect(deriveLocalSidebarStatus({
      status: 'running',
      lastOutputAt: 2_000,
    }, 10_000)).toEqual({
      key: 'active',
      label: 'ACTIVE',
      icon: '●',
      tooltip: 'Active — process is alive and recently produced output',
    });
    expect(deriveLocalSidebarStatus({
      status: 'running',
      lastOutputAt: 1_999,
    }, 10_000)).toEqual({
      key: 'idle',
      label: 'IDLE',
      icon: '–',
      tooltip: 'Idle — process is alive and ready for input',
    });
  });

  it('offers reconnection without claiming an unattached persistent shell exited or is ready', () => {
    const shell = localSession('panel', { status: 'failed', persistentLive: true, launch: { launchKind: 'shell' } });
    const result = buildSidebarProjectModel({
      project: baseProject, localSessions: [shell], covenSessions: [], query: '', filter: 'all',
    });
    expect(result.rows[0]).toMatchObject({
      meta: 'disconnected',
      status: {
        key: 'disconnected', label: 'RETRY',
        tooltip: 'Connection lost. Right-click the pane header and choose Retry to reconnect.',
      },
    });
    expect(deriveLocalSidebarStatus({
      ...shell, persistentLive: false, sessionDiscoveryPending: true,
    }).key).toBe('disconnected');
    expect(deriveLocalSidebarStatus({ ...shell, status: 'running' }).key).toBe('idle');
    expect(deriveLocalSidebarStatus({ ...shell, status: 'exited' }).key).toBe('exited');
    expect(deriveLocalSidebarStatus({ ...shell, launch: { launchKind: 'coven-recovery' } }).key).not.toBe('disconnected');
    expect(deriveLocalSidebarStatus({ ...shell, launch: { launchKind: 'coven-attach', recoveryRequired: true } }).key).not.toBe('disconnected');
  });

  it('treats failed local threads as exited even when attention or working flags are set', () => {
    expect(deriveLocalSidebarStatus({
      status: 'failed',
      needsAttention: true,
      spawning: true,
      isWorking: true,
      lastOutputAt: 9_999,
    }, 10_000)).toEqual({
      key: 'exited',
      label: 'EXITED',
      icon: '×',
      tooltip: 'Exited — process has ended',
    });
  });

  it('maps Coven statuses to sidebar states', () => {
    expect(deriveCovenSidebarStatus({ status: 'waiting' })).toEqual({
      key: 'attention',
      label: 'REPLY',
      icon: '!',
      tooltip: 'Attention — waiting for your response',
    });
    expect(deriveCovenSidebarStatus({ status: 'starting' }).key).toBe('busy');
    expect(deriveCovenSidebarStatus({ status: 'running' }).key).toBe('busy');
    expect(deriveCovenSidebarStatus({ status: 'failed' }).key).toBe('exited');
    expect(deriveCovenSidebarStatus({ status: 'completed' }).label).toBe('EXITED');
  });

  it('validates filters', () => {
    expect(normalizeSidebarFilter('agents')).toBe('agents');
    expect(normalizeSidebarFilter('ACTIVE')).toBe('active');
    expect(normalizeSidebarFilter(' bad ')).toBe('all');
    expect(normalizeSidebarFilter()).toBe('all');
  });

  it('keys a selection by session, so a rename keeps it', () => {
    expect(sidebarSelectionKey({ source: 'coven', id: 'coven-1' })).toBe('coven:coven-1');
    const thread = localSession('shell-api', { name: 'shell 8' });
    const before = localSidebarSelectionKey(baseProject, thread);
    expect(before).toBe('psyche:shell-api');
    expect(localSidebarSelectionKey(baseProject, { ...thread, name: 'API' })).toBe(before);
  });

  it('differentiates duplicate shell labels', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('shell-api', {
          name: 'shell 8',
          launch: { command: 'pnpm', args: ['dev'] },
          lastOutputAt: 9_000,
        }),
        localSession('shell-tests', {
          name: 'shell 8',
          launch: { command: 'vitest', args: ['--watch'] },
          lastOutputAt: 8_500,
        }),
      ],
      order: ['coven:coven-1', 'psyche:shell-api', 'psyche:shell-tests'],
      covenSessions: [covenSession('coven-1', { title: 'Agent Coven' })],
      query: '',
      filter: 'all',
      now: 10_000,
    });

    expect(result.rows[0]).toMatchObject({
      title: 'Agent Coven',
      source: 'coven',
      kind: 'agent',
      type: 'agents',
      meta: expect.stringContaining('Coven'),
    });
    expect(result.rows.slice(1).map((row) => row.title)).toEqual([
      'shell 8 · pnpm dev',
      'shell 8 · vitest --watch',
    ]);
  });

  it('lists sessions directly under their project, each naming its branch', () => {
    const result = buildSidebarProjectModel({
      project: {
        ...baseProject,
        worktrees: [
          { path: '/repo/one', branch: 'one', collapsed: true, dirty: true, missing: false },
          { path: '/repo/two', branch: 'two', collapsed: false, dirty: false, missing: false },
          { path: '/repo/empty', branch: 'empty', collapsed: false, dirty: false, missing: false },
        ],
      },
      localSessions: [
        localSession('two-shell', { worktreePath: '/repo/two' }),
        localSession('one-shell', { worktreePath: '/repo/one' }),
        localSession('two-git', { worktreePath: '/repo/two', kind: 'git' }),
        localSession('two-agent', { worktreePath: '/repo/two', kind: 'agent' }),
      ],
      order: ['psyche:two-shell', 'psyche:one-shell', 'psyche:two-git', 'psyche:two-agent'],
      covenSessions: [],
      now: 10_000,
    });

    // A branch folded by an older version still shows its sessions: the tree
    // no longer has a branch level to unfold.
    expect(result.rows.map((row) => [row.branch.title, row.id])).toEqual([
      ['two', 'two-shell'],
      ['one', 'one-shell'],
      ['two', 'two-git'],
      ['two', 'two-agent'],
    ]);
    expect(result.rows[1].branch.worktree).toMatchObject({ path: '/repo/one', dirty: true });
    expect(result).not.toHaveProperty('branches');
  });

  it('gives a row detail only when its title, icon and status leave something unsaid', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('plain'),
        localSession('files', { kind: 'git' }),
        localSession('agent', { kind: 'agent' }),
        localSession('codex', { kind: 'codex' }),
        localSession('server', { launch: { command: 'pnpm', args: ['dev'] } }),
      ],
      covenSessions: [],
      now: 10_000,
    });
    expect(Object.fromEntries(result.rows.map((row) => [row.id, row.meta]))).toEqual({
      plain: '', files: '', agent: '', codex: 'codex', server: 'pnpm dev',
    });
  });

  it('flattens filtered project models in stable sidebar order with display context', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('shell-api', {
          name: 'API',
          title: 'API',
          launch: { command: 'pnpm', args: ['dev'] },
          needsAttention: true,
          lastOutputAt: 9_000,
        }),
        localSession('shell-tests', {
          name: 'Tests',
          title: 'Tests',
          launch: { command: 'pnpm', args: ['vitest'] },
          lastOutputAt: 8_500,
        }),
      ],
      order: ['coven:coven-1', 'psyche:shell-api', 'psyche:shell-tests'],
      covenSessions: [covenSession('coven-1', { title: 'Review agent' })],
      query: '',
      filter: 'all',
      now: 10_000,
    });

    expect(flattenSidebarSearchResults([result])).toEqual([
      expect.objectContaining({
        key: 'coven:coven-1',
        source: 'coven',
        projectId: 'psyche',
        projectTitle: 'PSYCHE-BUILD',
        branchTitle: 'feat/web-pane-attention',
        title: 'Review agent',
        meta: 'Coven · running',
        status: expect.objectContaining({ label: 'BUSY' }),
      }),
      expect.objectContaining({
        key: 'psyche:shell-api',
        source: 'psyche',
        projectId: 'psyche',
        projectTitle: 'PSYCHE-BUILD',
        branchTitle: 'feat/web-pane-attention',
        title: 'API',
        meta: 'pnpm dev',
        status: expect.objectContaining({ label: 'REPLY' }),
      }),
      expect.objectContaining({
        key: 'psyche:shell-tests',
        source: 'psyche',
        projectId: 'psyche',
        projectTitle: 'PSYCHE-BUILD',
        branchTitle: 'feat/web-pane-attention',
        title: 'Tests',
        meta: 'pnpm vitest',
        status: expect.objectContaining({ label: 'ACTIVE' }),
      }),
    ]);
  });

  it('reuses normalized sidebar query matching when flattening search results', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('shell-api', {
          name: 'API server',
          title: 'API server',
          launch: { command: 'pnpm', args: ['dev'] },
          lastOutputAt: 9_000,
        }),
        localSession('shell-tests', {
          name: 'Tests',
          title: 'Tests',
          launch: { command: 'pnpm', args: ['vitest'] },
          lastOutputAt: 8_500,
        }),
      ],
      covenSessions: [],
      query: ' API ',
      filter: 'all',
      now: 10_000,
    });

    expect(flattenSidebarSearchResults([result]).map((row) => row.title)).toEqual(['API server']);
  });

  it('uses stable ordinals for duplicate titles without commands regardless of input order', () => {
    const localSessions = [
      localSession('shell-z', {
        name: 'shell 8',
        lastOutputAt: 9_000,
      }),
      localSession('shell-a', {
        name: 'shell 8',
        lastOutputAt: 9_000,
      }),
    ];

    const forward = buildSidebarProjectModel({
      project: baseProject,
      localSessions,
      covenSessions: [],
      query: '',
      filter: 'all',
      now: 10_000,
    });
    const reversed = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [...localSessions].reverse(),
      covenSessions: [],
      query: '',
      filter: 'all',
      now: 10_000,
    });

    expect(rowTitlesById(forward)).toEqual({
      'shell-a': 'shell 8 · 1',
      'shell-z': 'shell 8 · 2',
    });
    expect(rowTitlesById(reversed)).toEqual(rowTitlesById(forward));
  });

  it('suffixes duplicate command details deterministically when commands collide', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('shell-z', {
          name: 'shell 8',
          launch: { command: 'pnpm', args: ['dev'] },
          lastOutputAt: 9_000,
        }),
        localSession('shell-a', {
          name: 'shell 8',
          launch: { command: 'pnpm', args: ['dev'] },
          lastOutputAt: 9_000,
        }),
      ],
      covenSessions: [],
      query: '',
      filter: 'all',
      now: 10_000,
    });

    expect(rowTitlesById(result)).toEqual({
      'shell-a': 'shell 8 · pnpm dev · 1',
      'shell-z': 'shell 8 · pnpm dev · 2',
    });
    expect(result.rows.map((row) => row.selectionKey)).toEqual([
      'psyche:shell-a',
      'psyche:shell-z',
    ]);
  });

  it('lists rows in the saved order whatever is waiting or recently active', () => {
    const sessions = [
      localSession('idle', { name: 'idle', lastOutputAt: 1_000 }),
      localSession('selected', { name: 'selected', lastOutputAt: 1_000 }),
      localSession('attention', { name: 'attention', needsAttention: true, lastOutputAt: 9_000 }),
      localSession('busy', { name: 'busy', status: 'starting', spawning: true }),
      localSession('agent', { name: 'agent', kind: 'coven-code' }),
    ];
    const options = {
      project: baseProject,
      localSessions: sessions,
      covenSessions: [],
      query: '',
      filter: 'all',
      now: 10_000,
      order: ['psyche:idle', 'psyche:agent', 'psyche:busy', 'psyche:gone', 'psyche:selected', 'psyche:attention'],
    };
    const expected = ['idle', 'agent', 'busy', 'selected', 'attention'];

    expect(rowIds(buildSidebarProjectModel(options))).toEqual(expected);
    expect(rowIds(buildSidebarProjectModel({ ...options, now: 99_000 }))).toEqual(expected);
  });

  it('puts sessions missing from the saved order first, newest at the top', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('old', {}), localSession('newer', {}), localSession('newest', {}),
      ],
      covenSessions: [],
      order: ['psyche:old'],
      now: 10_000,
    });
    expect(rowIds(result)).toEqual(['newest', 'newer', 'old']);
  });

  it('searches across project, branch, category, title, id, kind, command, status, harness, cwd, and metadata', () => {
    const baseOptions = {
      project: baseProject,
      localSessions: [
        localSession('shell-tests', {
          name: 'shell 8',
          kind: 'shell',
          cwd: '/repo/psyche-build-wt/packages/ui',
          lastOutputAt: 9_000,
          launch: {
            command: 'vitest',
            args: ['--watch'],
            cwd: '/repo/psyche-build-wt/apps/web',
          },
        }),
        localSession('agent-local', {
          name: 'Planner',
          kind: 'agent',
          lastOutputAt: 0,
        }),
      ],
      covenSessions: [
        covenSession('coven-1', {
          title: 'Agent Coven',
          harness: 'Harness-X',
          cwd: '/repo/psyche-build-wt/services/api',
          status: 'waiting',
        }),
      ],
      filter: 'all',
      now: 10_000,
    };

    for (const query of [
      'psyche-build',
      '/repo/psyche-build',
      'web-pane-attention',
      '/repo/psyche-build-wt',
      'shells',
      'planner',
      'coven-1',
      'agent',
      'vitest',
      'reply',
      'waiting for your response',
      'harness-x',
      '/packages/ui',
      '/apps/web',
      '/services/api',
      'ready',
    ]) {
      expect(buildSidebarProjectModel({ ...baseOptions, query }).visibleCount).toBeGreaterThan(0);
    }
    expect(buildSidebarProjectModel({ ...baseOptions, query: 'missing' }).visibleCount).toBe(0);
  });

  it('applies filters including Active as busy plus active', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('agent-busy', { kind: 'agent', status: 'starting', spawning: true }),
        localSession('shell-active', { kind: 'shell', lastOutputAt: 9_000 }),
        localSession('shell-idle', { kind: 'shell', lastOutputAt: 500 }),
        localSession('shell-attention', { kind: 'shell', needsAttention: true }),
      ],
      covenSessions: [covenSession('coven-attention', { status: 'waiting' })],
      query: '',
      filter: 'active',
      now: 10_000,
    });

    expect(result.visibleCount).toBe(2);
    expect(rowIds(result).sort()).toEqual(['agent-busy', 'shell-active']);

    expect(buildSidebarProjectModel({
      project: baseProject,
      localSessions: [localSession('shell-active', { lastOutputAt: 9_000 })],
      covenSessions: [covenSession('coven-busy')],
      query: '',
      filter: 'agents',
      now: 10_000,
    }).rows.map((row) => row.type)).toEqual(['agents']);

    expect(buildSidebarProjectModel({
      project: baseProject,
      localSessions: [localSession('shell-attention', { needsAttention: true })],
      covenSessions: [covenSession('coven-attention', { status: 'waiting' })],
      query: '',
      filter: 'attention',
      now: 10_000,
    }).visibleCount).toBe(2);

    const shellsOnly = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('shell-active', { kind: 'shell', lastOutputAt: 9_000 }),
        localSession('agent-local', { kind: 'agent', lastOutputAt: 9_000 }),
      ],
      covenSessions: [covenSession('coven-attention', { status: 'waiting' })],
      query: '',
      filter: 'shells',
      now: 10_000,
    });

    expect(shellsOnly.visibleCount).toBe(1);
    expect(rowIds(shellsOnly)).toEqual(['shell-active']);
  });

  it('exposes a stable project key with count and attention totals', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [
        localSession('shell-active', { kind: 'shell', lastOutputAt: 9_000 }),
        localSession('shell-idle', { kind: 'shell', lastOutputAt: 500 }),
        localSession('agent-local', { kind: 'agent', needsAttention: true }),
      ],
      covenSessions: [covenSession('coven-attention', { status: 'waiting' })],
      query: '',
      filter: 'all',
      now: 10_000,
    });

    expect(result).toMatchObject({
      key: 'project:psyche',
      count: 4,
      visibleCount: 4,
      attentionCount: 2,
    });
    expect(result.rows.map((row) => row.type)).toEqual(['agents', 'agents', 'shells', 'shells']);
  });

  it('returns case-insensitive non-overlapping match ranges and highlights project, branch, title, and metadata', () => {
    expect(matchTextRanges('Bananana', 'ana')).toEqual([[1, 4], [5, 8]]);
    expect(matchTextRanges('Hello', '')).toEqual([]);
    expect(matchTextRanges('Agent Coven', 'cOv')).toEqual([[6, 9]]);

    const options = {
      project: { ...baseProject, name: 'Agent Garden' },
      localSessions: [
        localSession('shell-agent', {
          name: 'Agent shell',
          launch: { command: 'agent', args: ['watch'] },
          lastOutputAt: 9_000,
        }),
      ],
      covenSessions: [covenSession('agent-coven', { title: 'Agent Coven' })],
      filter: 'all',
      now: 10_000,
    };
    const result = buildSidebarProjectModel({ ...options, query: 'agent' });

    expect(result.titleMatches).toEqual([[0, 5]]);
    expect(result.rows[0].branch.titleMatches).toEqual([]);
    expect(result.rows[0].titleMatches).toEqual([[0, 5]]);
    expect(result.rows[1].metaMatches).toEqual([[0, 5]]);

    const branchResult = buildSidebarProjectModel({ ...options, query: 'web-pane' });

    expect(branchResult.rows[0].branch.title).toBe('feat/web-pane-attention');
    expect(branchResult.rows[0].branch.titleMatches).toEqual([[5, 13]]);
  });

  it('adds exact highlight ranges for searchable status labels', () => {
    const baseOptions = {
      project: baseProject,
      localSessions: [localSession('busy-shell', {
        name: 'busy-shell',
        status: 'starting',
        spawning: true,
      })],
      covenSessions: [covenSession('reply-coven', {
        title: 'reply-coven',
        status: 'waiting',
      })],
      filter: 'all',
      now: 10_000,
    };

    const busyResult = buildSidebarProjectModel({ ...baseOptions, covenSessions: [], query: 'busy' });
    expect(busyResult.rows[0].statusMatches).toEqual([[0, 4]]);

    const replyResult = buildSidebarProjectModel({ ...baseOptions, localSessions: [], query: 'reply' });
    expect(replyResult.rows[0].statusMatches).toEqual([[0, 5]]);
  });

  it('temporarily expands a matching collapsed project without mutating it or its worktree', () => {
    const project = {
      ...baseProject,
      collapsed: true,
      worktrees: [{ ...baseProject.worktrees[0], collapsed: true }],
    };

    const result = buildSidebarProjectModel({
      project,
      localSessions: [localSession('shell-1', { lastOutputAt: 9_000 })],
      covenSessions: [covenSession('coven-1')],
      query: 'psyche-build',
      filter: 'bad-filter',
      now: 10_000,
    });

    expect(project.collapsed).toBe(true);
    expect(project.worktrees[0].collapsed).toBe(true);
    expect(result.expanded).toBe(true);
    expect(result.autoExpanded).toBe(true);
    expect(result.visibleCount).toBe(2);
  });

  it('keeps sessions that belong to no worktree, and says so', () => {
    const result = buildSidebarProjectModel({
      project: baseProject,
      localSessions: [localSession('orphan-shell', {
        worktreePath: '/elsewhere/branch',
        lastOutputAt: 9_000,
      })],
      covenSessions: [covenSession('orphan-coven', {
        cwd: '/another/place',
      })],
      query: '',
      filter: 'all',
      now: 10_000,
    });

    expect(rowIds(result)).toEqual(['orphan-coven', 'orphan-shell']);
    for (const row of result.rows) {
      expect(row.branch).toMatchObject({
        title: 'No worktree',
        worktree: expect.objectContaining({ missing: true, virtual: true }),
      });
    }
  });

  it('exposes the shared working-indicator helper', () => {
    expect(sidebarTailIsWorking('⠹ compiling…')).toBe(true);
    expect(sidebarTailIsWorking('All done.')).toBe(false);
  });
});
