import { describe, expect, it } from 'vitest';
import {
  mainJs,
  indexHtml,
  stylesCss,
  functionSource,
  compileFunction,
  type PickerProject,
} from './fixtures.js';

describe('Tauri agent picker', () => {
  it('offers the fixed launch registry in product order', () => {
    const agentLaunchOptions = compileFunction<() => Array<Record<string, unknown>>>(
      functionSource('agentLaunchOptions'),
      {},
    );

    expect(agentLaunchOptions()).toEqual([
      { id: 'coven-code', label: 'Coven CLI', command: 'coven', args: [], kind: 'coven-code', harness: null },
      { id: 'copilot', label: 'Copilot CLI', command: 'coven', args: ['run', 'copilot'], kind: 'agent-copilot', harness: 'copilot' },
      { id: 'codex', label: 'Codex CLI', command: 'coven', args: ['run', 'codex'], kind: 'agent-codex', harness: 'codex' },
      { id: 'anthropic', label: 'Anthropic CLI', command: 'coven', args: ['run', 'claude'], kind: 'agent-anthropic', harness: 'claude' },
      { id: 'grok-build', label: 'Grok Build', command: 'coven', args: ['run', 'grok'], kind: 'agent-grok-build', harness: 'grok' },
    ]);
  });

  it('launches an agent through the Coven daemon with the prompt in the request body', async () => {
    const launchCalls: Array<[string, Record<string, unknown>]> = [];
    const events: string[] = [];
    const project: PickerProject = { id: 'project', root: '/repo' };
    const reservation: Record<string, unknown> = { id: 'reserved-thread' };
    let resolveLaunch!: (result: Record<string, unknown>) => void;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    const launchResult = new Promise<Record<string, unknown>>((resolve) => {
      resolveLaunch = resolve;
    });
    const entry = {
      id: 'codex',
      label: 'Codex CLI',
      command: 'coven',
      args: ['run', 'codex'],
      kind: 'agent-codex',
      harness: 'codex',
    };
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [entry],
        state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
        setStatus: () => undefined,
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        hasCovenLaunchRecovery: () => false,
        covenPromptDigest: async () => 'sha256:0f1e2d3c4b5a6978',
        reserveCovenLaunchThread: (options: Record<string, unknown>) => {
          events.push('reserve');
          expect(options).toMatchObject({
            project,
            projectRoot: '/repo',
            worktreePath: '/repo/worktree',
          });
          return reservation;
        },
        invoke: async (command: string, args: Record<string, unknown>) => {
          events.push('post');
          launchCalls.push([command, args]);
          markPostStarted();
          return launchResult;
        },
        covenLaunchOutcome: (result: Record<string, unknown>) =>
          result && result.status === 'accepted' && result.sessionId ? 'accepted' : 'failed',
        covenLaunchFailureStatus: () => 'Codex CLI launch failed',
        acceptCovenLaunchReservation: (
          thread: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => {
          events.push('persist-accepted-before-attach');
          expect(thread).toBe(reservation);
          return options;
        },
        markCovenLaunchRecoveryRequired: () => undefined,
        releaseCovenLaunchReservation: () => undefined,
      },
    );
    const launching = spawnAgentThread('codex', project, 'Fix the failing tests');
    await postStarted;
    expect(reservation.covenLaunchOutcomeInFlight).toBeInstanceOf(Promise);
    resolveLaunch({
      status: 'accepted',
      sessionId: '12345678-1234-4abc-8def-1234567890ab',
      harness: 'codex',
    });
    const result = await launching;

    expect(launchCalls).toEqual([
      [
        'coven_launch_session',
        {
          request: {
            projectRoot: '/repo',
            cwd: '/repo/worktree',
            harness: 'codex',
            prompt: 'Fix the failing tests',
            title: 'Codex CLI',
          },
        },
      ],
    ]);
    expect(events).toEqual([
      'reserve',
      'post',
      'persist-accepted-before-attach',
    ]);
    const created = result!;
    expect(result).toBe(created);
    expect(created).toMatchObject({
      name: 'Codex CLI',
      sessionId: '12345678-1234-4abc-8def-1234567890ab',
      harness: 'codex',
    });
    expect(created.promptDigest).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(JSON.stringify(created)).not.toContain('Fix the failing tests');
    expect(JSON.stringify(launchCalls[0]![1])).toContain('Fix the failing tests');
    expect(reservation.covenLaunchOutcomeInFlight).toBeNull();
  });

  it('does not reserve a delayed launch after project teardown starts', async () => {
    const statuses: Array<[string, string]> = [];
    let resolveDigest!: (value: string) => void;
    let markDigestStarted!: () => void;
    const digestStarted = new Promise<void>((resolve) => {
      markDigestStarted = resolve;
    });
    const digest = new Promise<string>((resolve) => {
      resolveDigest = resolve;
    });
    const project: PickerProject = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
    };
    let reservationAttempts = 0;
    let postAttempts = 0;
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', harness: 'codex' },
        ],
        state: { env: { coven_path: '/bin/coven' } },
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        hasCovenLaunchRecovery: () => false,
        covenPromptDigest: () => {
          markDigestStarted();
          return digest;
        },
        reserveCovenLaunchThread: async () => {
          reservationAttempts += 1;
          return { id: 'reservation' };
        },
        invoke: async () => {
          postAttempts += 1;
          return null;
        },
        covenLaunchOutcome: () => 'failed',
        covenLaunchFailureStatus: () => 'failed',
        markCovenLaunchRecoveryRequired: () => undefined,
        releaseCovenLaunchReservation: () => undefined,
        acceptCovenLaunchReservation: () => undefined,
      },
    );

    const launch = spawnAgentThread('codex', project, 'Fix it');
    await digestStarted;
    project.closing = true;
    resolveDigest('sha256:abc');

    await expect(launch).resolves.toBeNull();
    expect(reservationAttempts).toBe(0);
    expect(postAttempts).toBe(0);
    expect(statuses.at(-1)).toEqual([
      'Repo is closing; wait before starting an agent',
      'warn',
    ]);
  });

  it('releases a reservation if project teardown starts before daemon submission', async () => {
    const statuses: Array<[string, string]> = [];
    const reservation = { id: 'reservation' };
    let finishReservation!: () => void;
    let markReservationStarted!: () => void;
    const reservationStarted = new Promise<void>((resolve) => {
      markReservationStarted = resolve;
    });
    const reservationReady = new Promise<Record<string, unknown>>((resolve) => {
      finishReservation = () => resolve(reservation);
    });
    const project: PickerProject = {
      id: 'project',
      root: '/repo',
      name: 'Repo',
    };
    let postAttempts = 0;
    const released: unknown[] = [];
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', harness: 'codex' },
        ],
        state: { env: { coven_path: '/bin/coven' } },
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        hasCovenLaunchRecovery: () => false,
        covenPromptDigest: async () => 'sha256:abc',
        reserveCovenLaunchThread: () => {
          markReservationStarted();
          return reservationReady;
        },
        releaseCovenLaunchReservation: async (thread: unknown) => {
          released.push(thread);
          return true;
        },
        invoke: async () => {
          postAttempts += 1;
          return null;
        },
        covenLaunchOutcome: () => 'failed',
        covenLaunchFailureStatus: () => 'failed',
        markCovenLaunchRecoveryRequired: () => undefined,
        acceptCovenLaunchReservation: () => undefined,
      },
    );

    const launch = spawnAgentThread('codex', project, 'Fix it');
    await reservationStarted;
    project.closing = true;
    finishReservation();

    await expect(launch).resolves.toBeNull();
    expect(released).toEqual([reservation]);
    expect(postAttempts).toBe(0);
    expect(statuses.at(-1)).toEqual([
      'Repo is closing; Coven launch was not submitted',
      'warn',
    ]);
  });

  it('keeps the composer prompt when the Coven daemon rejects the launch', async () => {
    const reservationCalls: Array<Record<string, unknown>> = [];
    const released: unknown[] = [];
    let status: [string, string] | null = null;
    const project: PickerProject = { id: 'project', root: '/repo' };
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', command: 'coven', args: ['run', 'codex'], kind: 'agent-codex', harness: 'codex' },
        ],
        state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
        setStatus: (message: string, level: string) => { status = [message, level]; },
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        hasCovenLaunchRecovery: () => false,
        reserveCovenLaunchThread: (options: Record<string, unknown>) => {
          reservationCalls.push(options);
          return { id: 'reservation' };
        },
        invoke: async () => ({
          status: 'rejected',
          message: 'unknown harness `codex`',
        }),
        covenLaunchOutcome: (result: Record<string, unknown>) =>
          result && result.status === 'accepted' && result.sessionId
            ? 'accepted'
            : (result && (result.status === 'unavailable' || result.status === 'incompatible')
              ? 'recovery_required'
              : 'failed'),
        covenLaunchFailureStatus: (entry: { label: string }, result: Record<string, unknown>) =>
          result && result.status === 'rejected'
            ? entry.label + ' launch failed: ' + String(result.message)
            : 'Codex CLI launch failed',
        covenPromptDigest: async () => null,
        releaseCovenLaunchReservation: async (thread: unknown) => { released.push(thread); },
        markCovenLaunchRecoveryRequired: () => undefined,
        acceptCovenLaunchReservation: () => {
          throw new Error('rejected launch must not attach');
        },
      },
    );

    await expect(spawnAgentThread('codex', project, 'Fix the failing tests')).resolves.toBeNull();
    expect(reservationCalls).toHaveLength(1);
    expect(released).toHaveLength(1);
    expect(status).toEqual(['Codex CLI launch failed: unknown harness `codex`', 'error']);
  });

  it('maps an unavailable daemon to recovery-required guidance', async () => {
    let status: [string, string] | null = null;
    const project: PickerProject = { id: 'project', root: '/repo' };
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', command: 'coven', args: ['run', 'codex'], kind: 'agent-codex', harness: 'codex' },
        ],
        state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
        setStatus: (message: string, level: string) => { status = [message, level]; },
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        hasCovenLaunchRecovery: () => false,
        reserveCovenLaunchThread: () => ({ id: 'reservation' }),
        invoke: async () => ({
          status: 'unavailable',
          message: 'Coven daemon is not running; run `coven daemon start`',
        }),
        covenLaunchOutcome: (result: Record<string, unknown>) =>
          result && (result.status === 'unavailable' || result.status === 'incompatible')
            ? 'recovery_required'
            : 'failed',
        covenLaunchFailureStatus: (_entry: unknown, result: Record<string, unknown>) =>
          String(result.message),
        covenPromptDigest: async () => null,
        releaseCovenLaunchReservation: async () => true,
        markCovenLaunchRecoveryRequired: () => undefined,
        acceptCovenLaunchReservation: () => {
          throw new Error('unavailable launch must not attach');
        },
      },
    );

    await expect(spawnAgentThread('codex', project, 'Fix the failing tests')).resolves.toBeNull();
    expect(status).toEqual([
      'Coven daemon is not running; run `coven daemon start`',
      'error',
    ]);
  });

  it('rejects over-long prompts before any Coven exchange', async () => {
    const invokeCalls: unknown[] = [];
    let status: [string, string] | null = null;
    const project: PickerProject = { id: 'project', root: '/repo' };
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', command: 'coven', args: ['run', 'codex'], kind: 'agent-codex', harness: 'codex' },
        ],
        state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
        setStatus: (message: string, level: string) => { status = [message, level]; },
        COVEN_LAUNCH_PROMPT_MAX_CHARS: 8192,
        invoke: async (...args: unknown[]) => {
          invokeCalls.push(args);
          return { status: 'accepted', sessionId: 'x' };
        },
        covenLaunchOutcome: () => 'accepted',
        covenLaunchFailureStatus: () => 'unreachable',
        covenPromptDigest: async () => null,
        createThread: () => ({}),
      },
    );

    await expect(
      spawnAgentThread('codex', project, 'x'.repeat(8193)),
    ).resolves.toBeNull();
    expect(invokeCalls).toEqual([]);
    expect(status![0]).toContain('8192-character Coven launch limit');
  });

  it('requires a prompt before launching a Coven harness', async () => {
    const createCalls: Array<Record<string, unknown>> = [];
    let status: [string, string] | null = null;
    const project: PickerProject = { id: 'project', root: '/repo' };
    const spawnAgentThread = compileFunction<(
      agentId: string,
      project?: PickerProject,
      prompt?: string,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo/worktree' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'codex', label: 'Codex CLI', command: 'coven', args: ['run', 'codex'], kind: 'agent-codex' },
        ],
        state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
        setStatus: (message: string, level: string) => { status = [message, level]; },
        createThread: (options: Record<string, unknown>) => {
          createCalls.push(options);
          return options;
        },
      },
    );

    await expect(spawnAgentThread('codex', project, '   ')).resolves.toBeNull();
    expect(createCalls).toEqual([]);
    expect(status).toEqual([
      'Enter a prompt before starting an agent',
      'warn',
    ]);
  });

  it('delegates Coven CLI launches to ensureProjectCoven(project)', async () => {
    const project: PickerProject = { id: 'project', root: '/repo' };
    const result = { kind: 'coven-code' };
    let ensured: PickerProject | null = null;
    const spawnAgentThread = compileFunction<(agentId: string) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => project,
        selectedWorktree: () => ({ path: '/repo' }),
        showTerminalView: async () => { throw new Error('showTerminalView must not be called'); },
        agentLaunchOptions: () => [
          { id: 'coven-code', label: 'Coven CLI', command: 'coven', args: [], kind: 'coven-code' },
        ],
        state: { env: { coven_path: '/opt/homebrew/bin/coven' } },
        setStatus: () => undefined,
        ensureProjectCoven: async (value: PickerProject | null) => {
          ensured = value;
          return result;
        },
        createThread: () => { throw new Error('createThread must not be called'); },
      },
    );

    const launched = await spawnAgentThread('coven-code');

    expect(ensured).toBe(project);
    expect(launched).toBe(result);
  });

  it('does not fall back when Coven CLI is unavailable', async () => {
    let status: [string, string] | null = null;
    const spawnAgentThread = compileFunction<(agentId: string) => Promise<Record<string, unknown> | null>>(
      functionSource('spawnAgentThread'),
      {
        activeProject: () => ({ id: 'project', root: '/repo' }),
        selectedWorktree: () => ({ path: '/repo' }),
        showTerminalView: async () => true,
        agentLaunchOptions: () => [
          { id: 'coven-code', label: 'Coven CLI', command: 'coven', args: [], kind: 'coven-code' },
        ],
        state: { env: {} },
        setStatus: (message: string, level: string) => { status = [message, level]; },
        ensureProjectCoven: async () => { throw new Error('ensureProjectCoven must not be called'); },
        createThread: () => { throw new Error('createThread must not be called'); },
      },
    );

    await expect(spawnAgentThread('coven-code')).resolves.toBeNull();
    expect(status).toEqual([
      'Coven CLI not found — install @opencoven/cli and restart Psyche',
      'error',
    ]);
  });

  it('names the selected CLI when PTY startup fails', () => {
    expect(functionSource('spawnPty')).toContain(
      'setStatus(thread.name + " failed to start: " + msg, "error")',
    );
  });

  it('renders an accessible picker shell', () => {
    expect(indexHtml).toMatch(/id="agent-picker-overlay" hidden/);
    expect(indexHtml).toContain(
      '<span class="agent-picker-hint">prompt required except Coven CLI · enter to launch · esc to close</span>',
    );
    expect(indexHtml).toMatch(
      /id="agent-picker"[\s\S]*role="dialog"[\s\S]*aria-modal="true"[\s\S]*aria-labelledby="agent-picker-title"/,
    );
    expect(indexHtml).toMatch(
      /id="agent-picker-list"[\s\S]*role="listbox"[\s\S]*tabindex="0"/,
    );
    expect(stylesCss).toContain('.agent-picker-overlay[hidden] { display: none; }');
    expect(stylesCss).toContain('.agent-picker-option.is-selected');
  });

  it('uses the planned picker command class and visual contract', () => {
    expect(mainJs).toContain('<span class="agent-picker-option-command">');
    expect(mainJs).toContain(
      'escapeHtml([entry.command].concat(entry.args || []).join(" "))',
    );
    expect(mainJs).not.toContain('agent-picker-command');
    expect(stylesCss).not.toContain('.agent-picker-command');
    expect(stylesCss).toMatch(
      /\.agent-picker-overlay \{[\s\S]*position: fixed;[\s\S]*inset: 0;[\s\S]*z-index: 210;[\s\S]*display: flex;[\s\S]*align-items: center;[\s\S]*justify-content: center;[\s\S]*padding: 30px;[\s\S]*background: rgba\(5, 5, 8, 0\.62\);[\s\S]*animation: menu-rise 140ms ease-out;[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker \{[\s\S]*width: min\(440px, 100%\);[\s\S]*border: 1px solid var\(--border-strong\);[\s\S]*border-radius: 12px;[\s\S]*padding: 14px;[\s\S]*background: rgba\(var\(--rgb-s1\), calc\(var\(--bg-opacity\) \* 0\.99\)\);[\s\S]*box-shadow: 0 40px 100px rgba\(0, 0, 0, 0\.7\);[\s\S]*backdrop-filter: blur\(30px\);[\s\S]*-webkit-backdrop-filter: blur\(30px\);[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-head \{[\s\S]*display: flex;[\s\S]*align-items: baseline;[\s\S]*justify-content: space-between;[\s\S]*gap: 16px;[\s\S]*padding: 4px 6px 12px;[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-title \{[\s\S]*font-size: 15px;[\s\S]*font-weight: 700;[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-hint \{[\s\S]*font-size: 11px;[\s\S]*color: var\(--muted\);[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-list \{[\s\S]*display: grid;[\s\S]*gap: 4px;[\s\S]*outline: none;[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-option \{[\s\S]*display: flex;[\s\S]*align-items: center;[\s\S]*justify-content: space-between;[\s\S]*width: 100%;[\s\S]*padding: 10px 11px;[\s\S]*border: 1px solid transparent;[\s\S]*border-radius: 8px;[\s\S]*background: transparent;[\s\S]*color: var\(--text-soft\);[\s\S]*font: inherit;[\s\S]*text-align: left;[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-option:hover,[\s\S]*\.agent-picker-option\.is-selected \{[\s\S]*border-color: var\(--border-strong\);[\s\S]*background: var\(--surface-3\);[\s\S]*color: var\(--text\);[\s\S]*\}/,
    );
    expect(stylesCss).toMatch(
      /\.agent-picker-option-command \{[\s\S]*color: var\(--muted\);[\s\S]*font-family: var\(--font-mono\);[\s\S]*font-size: 11px;[\s\S]*\}/,
    );
    expect(stylesCss).toContain('@media (prefers-reduced-motion: reduce) {\n  .agent-picker-overlay { animation: none; }\n}');
  });
});
