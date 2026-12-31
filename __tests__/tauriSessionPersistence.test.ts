import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';

const repoRoot = process.cwd();
const tauriRoot = join(repoRoot, 'native/desktop/psyche-build-tauri');
const webRoot = join(tauriRoot, 'web');
const workspaceRoot = join(webRoot, 'workspace');
const packageJson = JSON.parse(
  readFileSync(join(tauriRoot, 'package.json'), 'utf8'),
) as { scripts: Record<string, string> };
const indexHtml = readFileSync(join(webRoot, 'index.html'), 'utf8');
const mainSource = readFileSync(join(webRoot, 'main.js'), 'utf8');

const workspaceModel = await import(
  pathToFileURL(join(workspaceRoot, 'workspace-model.mjs')).href
);
const { savedNameSource } = await import(
  pathToFileURL(join(webRoot, 'sessions/session-titles.mjs')).href
);
const workspaceEntry = await import(
  pathToFileURL(join(workspaceRoot, 'workspace-entry.js')).href
);

function countOccurrences(source: string, needle: string) {
  return source.split(needle).length - 1;
}

function functionSource(name: string) {
  const asyncStart = mainSource.indexOf(`async function ${name}(`);
  const syncStart = mainSource.indexOf(`function ${name}(`);
  const start = asyncStart === -1 ? syncStart : asyncStart;
  if (start === -1) throw new Error(`missing function ${name}`);
  const bodyStart = mainSource.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < mainSource.length; index += 1) {
    if (mainSource[index] === '{') depth += 1;
    if (mainSource[index] === '}') depth -= 1;
    if (depth === 0) return mainSource.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function compileFunction<T extends (...args: never[]) => unknown>(
  source: string,
  dependencies: Record<string, unknown> = {},
) {
  const names = Object.keys(dependencies);
  const values = Object.values(dependencies);
  return Function(...names, `"use strict"; return (${source});`)(...values) as T;
}

describe('a saved session order', () => {
  type Saved = Record<string, unknown> & { sessionOrder?: unknown };
  async function roundTrip(project: Saved, startingThreads: Array<{ id: string }> = []) {
    const PsycheSessions = await import(
      pathToFileURL(join(webRoot, 'sessions/session-entry.js')).href
    );
    const persistableSessionOrder = compileFunction(
      functionSource('persistableSessionOrder'), { state: { startingThreads } },
    );
    const persist = compileFunction<(value: Saved) => Saved>(
      functionSource('persistableProject'),
      { persistableSessionOrder, persistableBrowsers: () => ({}) },
    );
    const restore = compileFunction<(value: Saved) => Saved>(
      functionSource('sanitizeSavedProject'), { PsycheSessions },
    );
    // The page and the native store pass the workspace on as JSON, and the
    // model checks it on the way in.
    const workspace = workspaceModel.sanitizeWorkspaceV3(JSON.parse(JSON.stringify({
      version: 3, projects: [persist(project)], sessions: [],
    })));
    return restore(workspace.projects[0]).sessionOrder;
  }

  test('comes back after a restart, without a session that was still starting', async () => {
    const project = {
      id: 'p', root: '/repo', name: 'Repo',
      sessionOrder: ['psyche:new', 'psyche:b', 'coven:run', 'psyche:a'],
    };
    expect(await roundTrip(project, [{ id: 'new' }])).toEqual(['psyche:b', 'coven:run', 'psyche:a']);
  });

  test('is kept from both when two saved projects turn out to be one', () => {
    const merge = compileFunction<(target: Saved, incoming: Saved, prefer: boolean) => Saved>(
      functionSource('mergeRestoredProject'), {},
    );
    const merged = merge(
      { sessionOrder: ['psyche:a', 'psyche:b'] }, { sessionOrder: ['psyche:b', 'psyche:c'] }, false,
    );
    expect(merged.sessionOrder).toEqual(['psyche:a', 'psyche:b', 'psyche:c']);
  });

  test('is empty for a workspace saved before sessions could be reordered', async () => {
    expect(await roundTrip({ id: 'p', root: '/repo', name: 'Repo' })).toEqual([]);
  });
});

function createWorkspaceSaveRuntime(options: {
  invoke: (command: string, args: Record<string, any>) => Promise<unknown>;
}) {
  let frame: (() => void) | null = null;
  let value = 'initial';
  const saveNotice = { hidden: true };
  const announcements: string[] = [];
  const sources = [
    'queueWorkspaceSave',
    'saveWorkspaceNow',
    'saveWorkspaceSoon',
    'beginWorkspaceSaveCriticalSection',
    'flushWorkspaceSaveCriticalSection',
    'finishWorkspaceSaveCriticalSection',
  ].map(functionSource).join('\n');
  const runtime = Function(
    'invoke',
    'workspaceModel',
    'buildPersistedWorkspace',
    'setStatus',
    'workspaceSaveNotice',
    'toast',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `"use strict";
    var isRestoringWorkspace = false;
    var state = {};
    var saveWorkspaceTimer = 0;
    var workspaceSaveQueue = Promise.resolve();
    var workspaceSaveCriticalSection = null;
    ${sources}
    return {
      saveWorkspaceNow,
      saveWorkspaceSoon,
      beginWorkspaceSaveCriticalSection,
      flushWorkspaceSaveCriticalSection,
      finishWorkspaceSaveCriticalSection,
    };`,
  )(
    options.invoke,
    () => ({ sanitizeWorkspaceV3: (workspace: unknown) => workspace }),
    () => ({ value }),
    () => undefined,
    saveNotice,
    (message: string) => announcements.push(message),
    (callback: () => void) => {
      frame = callback;
      return 1;
    },
    () => {
      frame = null;
    },
  ) as {
    saveWorkspaceNow: () => Promise<boolean>;
    saveWorkspaceSoon: () => Promise<boolean> | undefined;
    beginWorkspaceSaveCriticalSection: () => Promise<Record<string, unknown>>;
    flushWorkspaceSaveCriticalSection: (
      section: Record<string, unknown>,
    ) => Promise<boolean>;
    finishWorkspaceSaveCriticalSection: (
      section: Record<string, unknown>,
    ) => Promise<boolean>;
  };
  return {
    runtime,
    saveNotice,
    announcements,
    setValue: (next: string) => { value = next; },
    runFrame: () => {
      const callback = frame;
      frame = null;
      callback?.();
    },
    hasFrame: () => frame !== null,
  };
}

describe('Tauri workspace persistence model', () => {
  test('imports v2 state without inventing sessions or layouts', () => {
    expect(
      workspaceModel.importWorkspaceV2({
        version: 2,
        activeProjectId: 'project-a',
        projects: [{ id: 'project-a', root: '/repo' }],
        sessions: [{ id: 'unexpected' }],
        paneLayouts: [{ projectId: 'project-a' }],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: null,
      projects: [{ id: 'project-a', root: '/repo' }],
      sessions: [],
      filesPanes: [],
      paneLayouts: [],
    });
  });

  test('validates persisted session descriptor kinds and Coven attach launches', () => {
    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'session-1.alpha:beta',
        projectId: 'project-a',
        worktreePath: '/repo',
        name: 'Shell',
        kind: 'not-a-real-kind',
        launchKind: 'shell',
        hidden: true,
        command: 'rm -rf /',
        env: { SECRET: 'nope' },
      }),
    ).toBeNull();

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-1',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'coven-attach',
      }),
    ).toBeNull();

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-1',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'coven-attach',
        launchKind: 'spawn',
      }),
    ).toBeNull();

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-1',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'coven-attach',
        launchKind: 'shell',
        covenSessionId: 'coven-session-1',
      }),
    ).toEqual({
      id: 'attach-1',
      projectId: 'project-a',
      worktreePath: '/repo',
      kind: 'coven-attach',
      launchKind: 'shell',
      hidden: false,
    });

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-2',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'shell',
        launchKind: 'coven-attach',
      }),
    ).toBeNull();
  });

  test('falls back to launch kind when persisted kind is omitted or null', () => {
    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'session-without-kind',
        projectId: 'project-a',
        worktreePath: '/repo',
        name: 'Shell',
        launchKind: 'shell',
        hidden: true,
        command: 'rm -rf /',
        env: { SECRET: 'nope' },
      }),
    ).toEqual({
      id: 'session-without-kind',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Shell',
      kind: 'shell',
      launchKind: 'shell',
      hidden: true,
    });

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'session-with-null-kind',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: null,
        launchKind: 'psyche',
      }),
    ).toEqual({
      id: 'session-with-null-kind',
      projectId: 'project-a',
      worktreePath: '/repo',
      kind: 'psyche',
      launchKind: 'psyche',
      hidden: false,
    });
  });

  test('accepts only safe Coven attachment identifiers', () => {
    expect(workspaceModel.isSafeCovenAttachmentId('a'.repeat(128))).toBe(true);
    expect(workspaceModel.isSafeCovenAttachmentId('a'.repeat(129))).toBe(false);
    expect(workspaceModel.isSafeCovenAttachmentId('space id')).toBe(false);
    expect(workspaceModel.isSafeCovenAttachmentId('slash/id')).toBe(false);
    expect(workspaceModel.isSafeCovenAttachmentId('café')).toBe(false);

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-safe',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'coven-attach',
        launchKind: 'coven-attach',
        covenSessionId: 'a'.repeat(128),
      }),
    ).toEqual({
      id: 'attach-safe',
      projectId: 'project-a',
      worktreePath: '/repo',
      kind: 'coven-attach',
      launchKind: 'coven-attach',
      hidden: false,
      covenSessionId: 'a'.repeat(128),
    });

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-long',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'coven-attach',
        launchKind: 'coven-attach',
        covenSessionId: 'a'.repeat(129),
      }),
    ).toBeNull();

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'attach-unsafe',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'coven-attach',
        launchKind: 'coven-attach',
        covenSessionId: 'space id',
      }),
    ).toBeNull();
  });

  test('migrates legacy Coven descriptors to Coven Code metadata', () => {
    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'code-legacy',
        projectId: 'project-a',
        worktreePath: '/repo',
        name: 'Coven',
        kind: 'coven-chat',
        launchKind: 'coven-chat',
        covenSessionId: '12345678-1234-4abc-8def-1234567890ab',
      }),
    ).toEqual({
      id: 'code-legacy',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven',
      kind: 'coven-code',
      launchKind: 'coven-code',
      hidden: false,
    });
  });

  test('rejects padded legacy Coven kinds in either descriptor field', () => {
    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'code-padded-kind',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: ' coven-chat ',
        launchKind: 'shell',
      }),
    ).toBeNull();

    expect(
      workspaceModel.sanitizeSessionDescriptor({
        id: 'code-padded-launch-kind',
        projectId: 'project-a',
        worktreePath: '/repo',
        kind: 'shell',
        launchKind: ' coven-chat ',
      }),
    ).toBeNull();
  });

  test('migrates the exact default Coven Code name and drops stale code-mode ids', () => {
    const descriptor = workspaceModel.sanitizeSessionDescriptor({
      id: 'code-current',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven Code',
      kind: 'coven-code',
      launchKind: 'coven-code',
      covenSessionId: '12345678-1234-4abc-8def-1234567890ab',
    });

    expect(descriptor).toEqual({
      id: 'code-current',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven CLI',
      kind: 'coven-code',
      launchKind: 'coven-code',
      hidden: false,
    });
    expect(descriptor).not.toHaveProperty('covenSessionId');
  });

  test('keeps custom Coven Code names unchanged while dropping stale ids', () => {
    const descriptor = workspaceModel.sanitizeSessionDescriptor({
      id: 'code-custom-name',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'My Coven Pairing',
      kind: 'coven-code',
      launchKind: 'coven-code',
      covenSessionId: '12345678-1234-4abc-8def-1234567890ab',
    });

    expect(descriptor).toEqual({
      id: 'code-custom-name',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'My Coven Pairing',
      kind: 'coven-code',
      launchKind: 'coven-code',
      hidden: false,
    });
    expect(descriptor).not.toHaveProperty('covenSessionId');
  });

  test('normalizes legacy Coven metadata before workspace state is returned', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'code-legacy',
        projects: [{ id: 'project-a', root: '/repo' }],
        sessions: [
          {
            id: 'code-legacy',
            projectId: 'project-a',
            worktreePath: '/repo',
            name: 'Coven Code',
            kind: 'coven-chat',
            launchKind: 'coven-chat',
            covenSessionId: '12345678-1234-4abc-8def-1234567890ab',
          },
        ],
        filesPanes: [],
        paneLayouts: [],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'code-legacy',
      projects: [{ id: 'project-a', root: '/repo' }],
      sessions: [
        {
          id: 'code-legacy',
          projectId: 'project-a',
          worktreePath: '/repo',
          name: 'Coven CLI',
          kind: 'coven-code',
          launchKind: 'coven-code',
          hidden: false,
        },
      ],
      filesPanes: [],
      paneLayouts: [],
    });
  });

  test('restores legacy Coven CLI sessions without stale metrics or session ids', () => {
    const sessionId = '12345678-1234-4abc-8def-1234567890ab';
    const descriptor = workspaceModel.sanitizeSessionDescriptor({
      id: 'code-legacy-restored',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven Code',
      kind: 'coven-chat',
      launchKind: 'coven-chat',
      covenSessionId: sessionId,
    });
    const restoredSessionThread = compileFunction<(
      saved: Record<string, unknown>,
      project: { id: string; root: string },
    ) => Record<string, any>>(functionSource('restoredSessionThread'), {
      PsycheSessions: { savedNameSource },
      restoredSessionLaunch: compileFunction(functionSource('restoredSessionLaunch')),
      createThreadPtyIoQueue: () => ({ closed: false }),
      loadingPaneMetrics: (launch: Record<string, unknown>) => ({
        provider: launch.metricsProvider,
      }),
    });
    const persistableSession = compileFunction<(
      thread: Record<string, unknown>,
    ) => Record<string, unknown> | null>(functionSource('persistableSession'));

    const restored = restoredSessionThread(descriptor, { id: 'project-a', root: '/repo' });

    expect(restored).toMatchObject({
      kind: 'coven-code',
      launch: {
        launchKind: 'coven-code',
        metricsProvider: null,
      },
      metrics: null,
    });
    expect(restored.launch).not.toHaveProperty('covenSessionId');
    expect(persistableSession(restored)).toEqual({
      id: 'code-legacy-restored',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven CLI',
      nameSource: 'manual',
      kind: 'coven-code',
      launchKind: 'coven-code',
      hidden: false,
    });
    expect(persistableSession(restored)).not.toHaveProperty('covenSessionId');
  });

  test('keeps attach ids and metrics only for restored attachments', () => {
    const restoredSessionThread = compileFunction<(
      saved: Record<string, unknown>,
      project: { id: string; root: string },
    ) => Record<string, any>>(functionSource('restoredSessionThread'), {
      PsycheSessions: { savedNameSource },
      restoredSessionLaunch: compileFunction(functionSource('restoredSessionLaunch')),
      createThreadPtyIoQueue: () => ({ closed: false }),
      loadingPaneMetrics: (launch: Record<string, unknown>) => ({
        provider: launch.metricsProvider,
        sessionId: launch.covenSessionId,
      }),
    });
    const persistableSession = compileFunction<(
      thread: Record<string, unknown>,
    ) => Record<string, unknown> | null>(functionSource('persistableSession'));

    const restored = restoredSessionThread({
      id: 'attach-restored',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Remote pair',
      kind: 'coven-attach',
      launchKind: 'coven-attach',
      covenSessionId: 'remote-123',
      hidden: false,
      status: 'running',
      persistentLive: true,
    }, { id: 'project-a', root: '/repo' });

    expect(restored).toMatchObject({
      kind: 'coven-attach',
      launch: {
        launchKind: 'coven-attach',
        covenSessionId: 'remote-123',
        metricsProvider: 'coven',
      },
      metrics: {
        provider: 'coven',
        sessionId: 'remote-123',
      },
    });
    expect(persistableSession(restored)).toEqual({
      id: 'attach-restored',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Remote pair',
      nameSource: 'manual',
      kind: 'coven-attach',
      launchKind: 'coven-attach',
      hidden: false,
      covenSessionId: 'remote-123',
    });
  });

  test('persistable sessions drop stray coven ids for bare Coven CLI panes', () => {
    const persistableSession = compileFunction<(
      thread: Record<string, unknown>,
    ) => Record<string, unknown> | null>(functionSource('persistableSession'));

    const persisted = persistableSession({
      id: 'code-stray',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven CLI',
      kind: 'coven-code',
      hidden: false,
      launch: {
        launchKind: 'coven-code',
        covenSessionId: 'stale-session-id',
      },
    });

    expect(persisted).toEqual({
      id: 'code-stray',
      projectId: 'project-a',
      worktreePath: '/repo',
      name: 'Coven CLI',
      kind: 'coven-code',
      launchKind: 'coven-code',
      hidden: false,
    });
    expect(persisted).not.toHaveProperty('covenSessionId');
  });

  test('round-trips bounded Coven launch recovery quarantine across restart', () => {
    const persistableSession = compileFunction<(
      thread: Record<string, unknown>,
    ) => Record<string, unknown> | null>(functionSource('persistableSession'));
    const restoredSessionThread = compileFunction<(
      saved: Record<string, unknown>,
      project: { id: string; root: string },
    ) => Record<string, any>>(functionSource('restoredSessionThread'), {
      PsycheSessions: { savedNameSource },
      restoredSessionLaunch: compileFunction(functionSource('restoredSessionLaunch'), {}),
      createThreadPtyIoQueue: () => ({ closed: false }),
      loadingPaneMetrics: () => {
        throw new Error('launch recovery must not load attachment metrics');
      },
    });
    const thread = {
      id: 'recovery-1',
      projectId: 'project-a',
      worktreePath: '/repo/worktree',
      name: 'Codex CLI launch recovery',
      kind: 'coven-recovery',
      hidden: false,
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
        promptDigest: 'sha256:must-not-persist',
        covenSessionId: 'must-not-persist',
      },
    };

    const persisted = persistableSession(thread);
    expect(persisted).toEqual({
      id: 'recovery-1',
      projectId: 'project-a',
      worktreePath: '/repo/worktree',
      name: 'Codex CLI launch recovery',
      kind: 'coven-recovery',
      launchKind: 'coven-recovery',
      hidden: false,
    });

    const sanitized = workspaceModel.sanitizeSessionDescriptor(persisted);
    expect(sanitized).toEqual(persisted);
    const restored = restoredSessionThread(sanitized, { id: 'project-a', root: '/repo' });
    expect(restored).toMatchObject({
      kind: 'coven-recovery',
      status: 'failed',
      spawning: false,
      sidebarStatusKey: 'error',
      launch: {
        launchKind: 'coven-recovery',
        projectRoot: '/repo',
        cwd: '/repo/worktree',
      },
    });
    expect(restored.launch).not.toHaveProperty('promptDigest');
    expect(restored.launch).not.toHaveProperty('covenSessionId');
  });

  test('collapses malformed, unknown, and duplicate pane leaves', () => {
    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          id: 'split-1',
          orientation: 'sideways',
          ratio: 2,
          first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
          second: {
            type: 'split',
            id: 'split-2',
            orientation: 'row',
            ratio: -1,
            first: { type: 'leaf', id: 'leaf-b', threadId: 'thread-a' },
            second: { type: 'leaf', id: 'leaf-c', threadId: 'missing' },
          },
        },
        new Set(['thread-a']),
      ),
    ).toEqual({
      type: 'leaf',
      id: 'leaf-a',
      threadId: 'thread-a',
    });

    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          id: 'split-3',
          orientation: 'row',
          ratio: 2,
          first: { type: 'leaf', id: 'leaf-d', threadId: 'thread-d' },
          second: { type: 'leaf', id: 'leaf-e', threadId: 'thread-e' },
        },
        new Set(['thread-d', 'thread-e']),
      ),
    ).toEqual({
      type: 'split',
      id: 'split-3',
      orientation: 'row',
      ratio: 1,
      first: { type: 'leaf', id: 'leaf-d', threadId: 'thread-d' },
      second: { type: 'leaf', id: 'leaf-e', threadId: 'thread-e' },
    });
  });

  test('drops invalid leaf ids and collapses malformed split ids', () => {
    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          orientation: 'row',
          first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
          second: { type: 'leaf', threadId: 'thread-b' },
        },
        new Set(['thread-a', 'thread-b']),
      ),
    ).toEqual({
      type: 'leaf',
      id: 'leaf-a',
      threadId: 'thread-a',
    });

    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          id: 'split invalid',
          orientation: 'row',
          first: { type: 'leaf', id: 'leaf-c', threadId: 'thread-c' },
          second: { type: 'leaf', id: 'leaf-d', threadId: 'thread-d' },
        },
        new Set(['thread-c', 'thread-d']),
      ),
    ).toEqual({
      type: 'leaf',
      id: 'leaf-c',
      threadId: 'thread-c',
    });

    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          orientation: 'row',
          first: { type: 'leaf', id: 'leaf-e', threadId: 'thread-e' },
          second: { type: 'leaf', id: 'leaf-f', threadId: 'thread-f' },
        },
        new Set(['thread-e', 'thread-f']),
      ),
    ).toEqual({
      type: 'leaf',
      id: 'leaf-e',
      threadId: 'thread-e',
    });
  });

  test('reconciles live, missing, and unknown sessions', () => {
    expect(
      workspaceModel.reconcileSessions(
        [
          {
            id: 'live-1',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'psyche',
            name: 'Live',
            launchKind: 'psyche',
          },
          {
            id: 'missing-1',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
          },
        ],
        ['orphan-b', 'live-1', 'orphan-a', 'live-1'],
      ),
    ).toEqual({
      sessions: [
        {
          id: 'live-1',
          projectId: 'project-a',
          worktreePath: '/repo',
          name: 'Live',
          kind: 'psyche',
          launchKind: 'psyche',
          hidden: false,
          status: 'running',
          persistentLive: true,
        },
        {
          id: 'missing-1',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
          status: 'exited',
          persistentLive: false,
        },
      ],
      unknownLiveIds: ['orphan-a', 'orphan-b'],
    });
  });

  test('dedupes workspace sessions and pane layouts', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'live-1',
        projects: [
          { id: 'project-a', root: '/repo' },
          { id: 'project-b', root: '/repo-b' },
        ],
        sessions: [
          {
            id: 'live-1',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            command: 'ignore-me',
            env: { SECRET: 'nope' },
          },
          {
            id: 'live-1',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
          {
            id: 'live-2',
            projectId: 'project-b',
            worktreePath: '/repo-b',
            kind: 'psyche',
            launchKind: 'psyche',
            hidden: false,
          },
        ],
        filesPanes: [],
        paneLayouts: [
          {
            projectId: 'project-a',
            worktreePath: '/repo',
            root: {
              type: 'split',
              id: 'split-a',
              first: { type: 'leaf', id: 'leaf-a', threadId: 'live-1' },
              second: { type: 'leaf', id: 'leaf-b', threadId: 'live-2' },
            },
            focusedLeafId: 'leaf-a',
          },
          {
            projectId: 'project-b',
            worktreePath: '/repo-b',
            root: {
              type: 'leaf',
              id: 'leaf-c',
              threadId: 'live-1',
            },
            focusedLeafId: 'leaf-c',
          },
        ],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'live-1',
      projects: [
        { id: 'project-a', root: '/repo' },
        { id: 'project-b', root: '/repo-b' },
      ],
      sessions: [
        {
          id: 'live-1',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
        {
          id: 'live-2',
          projectId: 'project-b',
          worktreePath: '/repo-b',
          kind: 'psyche',
          launchKind: 'psyche',
          hidden: false,
        },
      ],
      filesPanes: [],
      paneLayouts: [
        {
          projectId: 'project-a',
          worktreePath: '/repo',
          root: { type: 'leaf', id: 'leaf-a', threadId: 'live-1' },
          focusedLeafId: 'leaf-a',
        },
      ],
    });
  });

  test('keeps one Files pane per worktree and allows visible Files leaves in saved layouts', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'thread-a',
        projects: [{ id: 'project-a', root: '/repo' }],
        sessions: [
          {
            id: 'thread-a',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
          },
        ],
        filesPanes: [
          {
            id: 'files-a',
            projectId: 'project-a',
            workspaceRoot: '/repo',
            hidden: false,
          },
          {
            id: 'files-b',
            projectId: 'project-a',
            workspaceRoot: '/repo',
            hidden: true,
          },
        ],
        paneLayouts: [
          {
            projectId: 'project-a',
            worktreePath: '/repo',
            root: {
              type: 'split',
              id: 'split-a',
              first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
              second: { type: 'leaf', id: 'leaf-b', threadId: 'files-a' },
            },
            focusedLeafId: 'leaf-b',
          },
        ],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a',
      projects: [{ id: 'project-a', root: '/repo' }],
      sessions: [
        {
          id: 'thread-a',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
      ],
      filesPanes: [
        {
          id: 'files-a',
          projectId: 'project-a',
          workspaceRoot: '/repo',
          hidden: false,
        },
      ],
      paneLayouts: [
        {
          projectId: 'project-a',
          worktreePath: '/repo',
          root: {
            type: 'split',
            id: 'split-a',
            orientation: 'column',
            ratio: 0.5,
            first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
            second: { type: 'leaf', id: 'leaf-b', threadId: 'files-a' },
          },
          focusedLeafId: 'leaf-b',
        },
      ],
    });
  });

  test('drops duplicate Files pane ids across different worktrees', () => {
    const sanitized = workspaceModel.sanitizeWorkspaceV3({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: null,
      projects: [{ id: 'project-a', root: '/repo' }],
      sessions: [],
      filesPanes: [
        {
          id: 'files-1',
          projectId: 'project-a',
          workspaceRoot: '/repo',
          hidden: false,
        },
        {
          id: 'files-1',
          projectId: 'project-a',
          workspaceRoot: '/repo/worktree',
          hidden: false,
        },
      ],
      paneLayouts: [],
    });

    expect(sanitized?.filesPanes).toEqual([
      {
        id: 'files-1',
        projectId: 'project-a',
        workspaceRoot: '/repo',
        hidden: false,
      },
    ]);
  });

  test('drops duplicate leaf ids across distinct sessions', () => {
    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          id: 'split-a',
          orientation: 'row',
          first: { type: 'leaf', id: 'leaf-shared', threadId: 'thread-a' },
          second: { type: 'leaf', id: 'leaf-shared', threadId: 'thread-b' },
        },
        new Set(['thread-a', 'thread-b']),
      ),
    ).toEqual({
      type: 'leaf',
      id: 'leaf-shared',
      threadId: 'thread-a',
    });
  });

  test('collapses duplicate split ids across sibling branches', () => {
    expect(
      workspaceModel.sanitizePaneTree(
        {
          type: 'split',
          id: 'split-root',
          orientation: 'row',
          first: {
            type: 'split',
            id: 'split-shared',
            orientation: 'column',
            first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
            second: { type: 'leaf', id: 'leaf-b', threadId: 'thread-b' },
          },
          second: {
            type: 'split',
            id: 'split-shared',
            orientation: 'column',
            first: { type: 'leaf', id: 'leaf-c', threadId: 'thread-c' },
            second: { type: 'leaf', id: 'leaf-d', threadId: 'thread-d' },
          },
        },
        new Set(['thread-a', 'thread-b', 'thread-c', 'thread-d']),
      ),
    ).toEqual({
      type: 'split',
      id: 'split-root',
      orientation: 'row',
      ratio: 0.5,
      first: {
        type: 'split',
        id: 'split-shared',
        orientation: 'column',
        ratio: 0.5,
        first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
        second: { type: 'leaf', id: 'leaf-b', threadId: 'thread-b' },
      },
      second: { type: 'leaf', id: 'leaf-c', threadId: 'thread-c' },
    });
  });

  test('does not let a duplicate layout consume a later matching thread', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'thread-a',
        projects: [
          { id: 'project-a', root: '/repo' },
          { id: 'project-b', root: '/repo-b' },
        ],
        sessions: [
          {
            id: 'thread-a',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
          {
            id: 'thread-b',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
        ],
        filesPanes: [],
        paneLayouts: [
          {
            projectId: 'project-a',
            worktreePath: '/repo',
            root: {
              type: 'leaf',
              id: 'leaf-a',
              threadId: 'thread-b',
            },
            focusedLeafId: 'leaf-a',
          },
          {
            projectId: 'project-a',
            worktreePath: '/repo',
            root: {
              type: 'leaf',
              id: 'leaf-b',
              threadId: 'thread-a',
            },
            focusedLeafId: 'leaf-b',
          },
          {
            projectId: 'project-b',
            worktreePath: '/repo-b',
            root: {
              type: 'leaf',
              id: 'leaf-c',
              threadId: 'thread-a',
            },
            focusedLeafId: 'leaf-c',
          },
        ],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a',
      projects: [
        { id: 'project-a', root: '/repo' },
        { id: 'project-b', root: '/repo-b' },
      ],
      sessions: [
        {
          id: 'thread-a',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
        {
          id: 'thread-b',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
      ],
      filesPanes: [],
      paneLayouts: [
        {
          projectId: 'project-a',
          worktreePath: '/repo',
          root: {
            type: 'leaf',
            id: 'leaf-a',
            threadId: 'thread-b',
          },
          focusedLeafId: 'leaf-a',
        },
      ],
    });
  });

  test('does not let a discarded malformed branch consume a later matching thread', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'thread-a',
        projects: [
          { id: 'project-a', root: '/repo' },
          { id: 'project-b', root: '/repo-b' },
        ],
        sessions: [
          {
            id: 'thread-a',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
          {
            id: 'thread-b',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
        ],
        filesPanes: [],
        paneLayouts: [
          {
            projectId: 'project-a',
            worktreePath: '/repo',
            root: {
              type: 'split',
              id: 'split invalid',
              first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-b' },
              second: { type: 'leaf', id: 'leaf-b', threadId: 'thread-a' },
            },
            focusedLeafId: 'leaf-a',
          },
          {
            projectId: 'project-b',
            worktreePath: '/repo-b',
            root: {
              type: 'leaf',
              id: 'leaf-c',
              threadId: 'thread-a',
            },
            focusedLeafId: 'leaf-c',
          },
        ],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a',
      projects: [
        { id: 'project-a', root: '/repo' },
        { id: 'project-b', root: '/repo-b' },
      ],
      sessions: [
        {
          id: 'thread-a',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
        {
          id: 'thread-b',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
      ],
      filesPanes: [],
      paneLayouts: [
        {
          projectId: 'project-a',
          worktreePath: '/repo',
          root: {
            type: 'leaf',
            id: 'leaf-a',
            threadId: 'thread-b',
          },
          focusedLeafId: 'leaf-a',
        },
      ],
    });
  });

  test('rejects pane layouts whose owners are not saved projects', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'thread-a',
        projects: [{ id: 'project-a', root: '/repo' }],
        sessions: [
          {
            id: 'thread-a',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
        ],
        paneLayouts: [
          {
            projectId: 'project-missing',
            worktreePath: '/repo',
            root: {
              type: 'leaf',
              id: 'leaf-a',
              threadId: 'thread-a',
            },
            focusedLeafId: 'leaf-a',
          },
        ],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a',
      projects: [{ id: 'project-a', root: '/repo' }],
      sessions: [
        {
          id: 'thread-a',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
      ],
      filesPanes: [],
      paneLayouts: [],
    });
  });

  test('drops sessions whose owners are not saved projects', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'orphan-thread',
        projects: [{ id: 'project-a', root: '/repo' }],
        sessions: [
          {
            id: 'orphan-thread',
            projectId: 'project-missing',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
          },
        ],
        paneLayouts: [],
      }),
    ).toMatchObject({
      activeThreadId: null,
      sessions: [],
    });
  });

  test('filters pane layouts to the matching project and worktree session scope', () => {
    expect(
      workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'project-a',
        activeThreadId: 'thread-a',
        projects: [
          { id: 'project-a', root: '/repo' },
          { id: 'project-b', root: '/repo-b' },
        ],
        sessions: [
          {
            id: 'thread-a',
            projectId: 'project-a',
            worktreePath: '/repo',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
          {
            id: 'thread-b',
            projectId: 'project-a',
            worktreePath: '/repo-b',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
          {
            id: 'thread-c',
            projectId: 'project-b',
            worktreePath: '/repo-b',
            kind: 'shell',
            launchKind: 'shell',
            hidden: false,
          },
        ],
        filesPanes: [],
        paneLayouts: [
          {
            projectId: 'project-a',
            worktreePath: '/repo',
            root: {
              type: 'split',
              id: 'split-a',
              first: { type: 'leaf', id: 'leaf-a', threadId: 'thread-a' },
              second: { type: 'leaf', id: 'leaf-b', threadId: 'thread-b' },
            },
            focusedLeafId: 'leaf-a',
          },
          {
            projectId: 'project-b',
            worktreePath: '/repo-b',
            root: {
              type: 'leaf',
              id: 'leaf-c',
              threadId: 'thread-c',
            },
            focusedLeafId: 'leaf-c',
          },
        ],
      }),
    ).toEqual({
      version: 3,
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a',
      projects: [
        { id: 'project-a', root: '/repo' },
        { id: 'project-b', root: '/repo-b' },
      ],
      sessions: [
        {
          id: 'thread-a',
          projectId: 'project-a',
          worktreePath: '/repo',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
        {
          id: 'thread-b',
          projectId: 'project-a',
          worktreePath: '/repo-b',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
        {
          id: 'thread-c',
          projectId: 'project-b',
          worktreePath: '/repo-b',
          kind: 'shell',
          launchKind: 'shell',
          hidden: false,
        },
      ],
      filesPanes: [],
      paneLayouts: [
        {
          projectId: 'project-a',
          worktreePath: '/repo',
          root: {
            type: 'leaf',
            id: 'leaf-a',
            threadId: 'thread-a',
          },
          focusedLeafId: 'leaf-a',
        },
        {
          projectId: 'project-b',
          worktreePath: '/repo-b',
          root: {
            type: 'leaf',
            id: 'leaf-c',
            threadId: 'thread-c',
          },
          focusedLeafId: 'leaf-c',
        },
      ],
    });
  });

  test('keeps bundle wiring ahead of main.js', () => {
    expect(packageJson.scripts['build:web']).toBe('node scripts/build-web.mjs');
    expect(countOccurrences(indexHtml, 'src="./editor.bundle.js"')).toBe(1);
    expect(countOccurrences(indexHtml, 'src="./sessions.bundle.js"')).toBe(1);
    expect(countOccurrences(indexHtml, 'src="./panes.bundle.js"')).toBe(1);
    expect(countOccurrences(indexHtml, 'src="./workspace.bundle.js"')).toBe(1);
    expect(countOccurrences(indexHtml, 'src="./main.js"')).toBe(1);
    expect(indexHtml.indexOf('src="./workspace.bundle.js"')).toBeLessThan(
      indexHtml.indexOf('src="./main.js"'),
    );
    expect(Object.keys(workspaceEntry).sort()).toEqual([
      'createAddProjectController',
      'displayPath',
      'importWorkspaceV2',
      'isSafeCovenAttachmentId',
      'parseRepository',
      'reconcileSessions',
      'refreshProjectWorktrees',
      'sanitizePaneTree',
      'sanitizeSessionDescriptor',
      'sanitizeWorkspaceV3',
    ]);
  });

  test('serializes native workspace saves in mutation order', () => {
    expect(mainSource).toContain('var workspaceSaveQueue = Promise.resolve();');
    expect(mainSource).toContain(
      'var save = workspaceSaveQueue.then(function () {',
    );
    expect(mainSource).toContain('return workspaceSaveQueue;');
    expect(mainSource).toContain('await saveWorkspaceNow();');
  });

  test('defers saves during project removal and flushes the final state exactly once', async () => {
    const saved: string[] = [];
    const { runtime, setValue, hasFrame } = createWorkspaceSaveRuntime({
      invoke: async (command, args) => {
        expect(command).toBe('workspace_save');
        saved.push(args.workspace.value);
      },
    });

    runtime.saveWorkspaceSoon();
    expect(hasFrame()).toBe(true);
    const section = await runtime.beginWorkspaceSaveCriticalSection();
    expect(hasFrame()).toBe(false);

    setValue('provisional');
    let durable = false;
    const durability = runtime.saveWorkspaceNow().then(() => {
      durable = true;
    });
    await Promise.resolve();
    expect(durable).toBe(false);

    setValue('final');
    await runtime.finishWorkspaceSaveCriticalSection(section);
    await durability;

    expect(saved).toEqual(['final']);
    expect(durable).toBe(true);
  });

  test('rechecks the save version before atomically closing the critical section', async () => {
    const saved: string[] = [];
    const { runtime, setValue } = createWorkspaceSaveRuntime({
      invoke: async (_command, args) => {
        saved.push(args.workspace.value);
      },
    });
    const section = await runtime.beginWorkspaceSaveCriticalSection();
    const mutableSection = section as {
      hasFlushed: boolean;
    };
    let hasFlushed = false;
    let lateSave: Promise<boolean> | undefined;
    Object.defineProperty(mutableSection, 'hasFlushed', {
      configurable: true,
      get: () => hasFlushed,
      set: (value: boolean) => {
        hasFlushed = value;
        if (value && !lateSave) {
          queueMicrotask(() => {
            setValue('late');
            lateSave = runtime.saveWorkspaceNow();
          });
        }
      },
    });

    setValue('final');
    await runtime.finishWorkspaceSaveCriticalSection(section);
    await lateSave;

    expect(saved).toEqual(['final', 'late']);
  });

  test('keeps the unsaved warning through a failed retry and saves the latest selection after recovery', async () => {
    let writable = false;
    let saved = 'prior';
    const { runtime, setValue, saveNotice, announcements } = createWorkspaceSaveRuntime({
      invoke: async (_command, { workspace }) => {
        if (!writable) throw new Error('storage unavailable');
        saved = workspace.value;
      },
    });
    setValue('new project');
    await expect(runtime.saveWorkspaceNow()).rejects.toThrow();
    expect(saveNotice.hidden).toBe(false);
    await expect(runtime.saveWorkspaceNow()).rejects.toThrow();
    expect(saveNotice.hidden).toBe(false);
    expect(saved).toBe('prior');
    expect(announcements).toEqual([]);

    setValue('latest project');
    writable = true;
    await runtime.saveWorkspaceNow();
    expect(saved).toBe('latest project');
    expect(saveNotice.hidden).toBe(true);
    expect(announcements).toEqual(['Workspace saved.']);
    await runtime.saveWorkspaceNow();
    expect(announcements).toHaveLength(1);
  });

  test('keeps the warning visible while a newer selection awaits a write', async () => {
    let settle: (() => void) | undefined;
    let writable = false;
    const { runtime, setValue, runFrame, saveNotice, announcements } = createWorkspaceSaveRuntime({
      invoke: async () => {
        if (!writable) throw new Error('write denied');
        await new Promise<void>((resolve) => { settle = resolve; });
      },
    });
    await expect(runtime.saveWorkspaceNow()).rejects.toThrow();
    writable = true;
    const retry = runtime.saveWorkspaceNow();
    await new Promise(resolve => setTimeout(resolve, 0));
    setValue('newer');
    runtime.saveWorkspaceSoon();
    settle!();
    await retry;
    expect(saveNotice.hidden).toBe(false);
    runFrame();
    await new Promise(resolve => setTimeout(resolve, 0));
    settle!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(saveNotice.hidden).toBe(true);
    expect(announcements).toEqual(['Workspace saved.']);
  });

  test('takes queued workspace snapshots lazily after earlier saves settle', async () => {
    let releaseFirst: (() => void) | undefined;
    const saved: string[] = [];
    const { runtime, setValue } = createWorkspaceSaveRuntime({
      invoke: async (_command, args) => {
        saved.push(args.workspace.value);
        if (saved.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });

    setValue('first');
    const first = runtime.saveWorkspaceNow();
    while (!releaseFirst) await Promise.resolve();
    setValue('second');
    const second = runtime.saveWorkspaceNow();
    setValue('final');
    releaseFirst?.();
    await Promise.all([first, second]);

    expect(saved).toEqual(['first', 'final']);
  });

  test('serializes sessions, Files panes, and pane layouts into workspace v3', () => {
    expect(functionSource('persistableSession')).not.toMatch(/term|host|pane|fit/);
    expect(functionSource('persistableFilesPanes')).toContain('filesPanes.forEach');
    expect(functionSource('persistablePaneLayouts')).toContain('paneLayouts.forEach');
    expect(functionSource('buildPersistedWorkspace')).toContain('version: 3');
    expect(functionSource('buildPersistedWorkspace')).toContain('sessions:');
    expect(functionSource('buildPersistedWorkspace')).toContain('filesPanes:');
    expect(functionSource('buildPersistedWorkspace')).toContain('paneLayouts:');
  });

  test('loads and saves the complete native workspace document', () => {
    expect(functionSource('queueWorkspaceSave')).toContain('invoke("workspace_save"');
    expect(functionSource('readSavedWorkspace')).toContain('invoke("workspace_load"');
    expect(functionSource('readSavedWorkspace')).toContain('sanitizeWorkspaceV3');
    expect(functionSource('handleWindowCloseRequested')).toContain('await saveWorkspaceNow()');
  });

  test('preserves legacy project records without returning them as trusted workspace state', async () => {
    const legacy = JSON.stringify({
      version: 2,
      activeProjectId: 'legacy-project',
      projects: [{ id: 'legacy-project', root: '/legacy/repo' }],
    });
    const storage = new Map([['legacy-workspace', legacy]]);
    const statuses: Array<[string, string]> = [];
    const legacyWorkspaceMigration = { projectsPreserved: false };
    const readSavedWorkspace = compileFunction<() => Promise<unknown>>(
      functionSource('readSavedWorkspace'),
      {
        workspaceModel: () => ({
          sanitizeWorkspaceV3: (value: unknown) => value,
          importWorkspaceV2: () => {
            throw new Error('legacy project roots must not become workspace authority');
          },
        }),
        invoke: async (command: string) => {
          expect(command).toBe('workspace_load');
          return null;
        },
        localStorage: {
          getItem: (key: string) => storage.get(key) || null,
        },
        LEGACY_WORKSPACE_STATE_KEY: 'legacy-workspace',
        legacyWorkspaceMigration,
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
      },
    );

    await expect(readSavedWorkspace()).resolves.toBeNull();
    expect(storage.get('legacy-workspace')).toBe(legacy);
    expect(legacyWorkspaceMigration.projectsPreserved).toBe(true);
    expect(statuses).toEqual([[
      'Legacy projects were preserved but cannot be opened automatically; reopen them with the folder picker.',
      'warn',
    ]]);
  });

  test('contains best-effort beforeunload save failures', () => {
    expect(functionSource('handleWindowBeforeUnload')).toContain(
      'saveWorkspaceNow().catch(function () {})',
    );
  });

  test.each([
    'commitPanePlacement',
    'movePaneTo',
    'focusThread',
    'detachThreadPane',
    'hideThread',
    'reopenThread',
    'renameThread',
  ])('saves after durable pane mutation in %s', (name) => {
    expect(functionSource(name)).toContain('saveWorkspaceSoon()');
  });

  test('saves coalesced split mutations with the pane-tree frame', () => {
    expect(functionSource('updateActiveSplit')).toContain('schedulePaneTreeLayout(');
    expect(functionSource('schedulePaneTreeLayout')).toContain('saveWorkspaceSoon()');
  });

  test('creates the durable session before mutating webview thread state', () => {
    const create = functionSource('createThread');
    const preAdmission = 'createNativeSessionForThread(thread, { mode: "pre-admission" })';
    expect(create).toContain(preAdmission);
    expect(create.indexOf(preAdmission)).toBeLessThan(
      create.indexOf('state.threads.push(thread)'),
    );
    expect(create).toContain('attachThreadClientAndResolveRecovery(thread)');
    const nativeCreate = functionSource('createNativeSessionForThread');
    expect(nativeCreate).toContain('nativeSessionCreatesByProject.set');
    expect(nativeCreate).toContain('invoke("native_session_create"');
    expect(nativeCreate).toContain('finally');
  });

  test.each(['live', 'gone', 'closing'] as const)('Retry resolves unknown session discovery before acting (%s)', async (outcome) => {
    const thread = {
      id: 'panel', projectId: 'project', launch: { launchKind: 'shell' },
      status: 'failed', persistentLive: false, sessionDiscoveryPending: true, closeStarted: false,
    };
    const create = vi.fn();
    const attach = vi.fn().mockResolvedValue(true);
    const invalidLists = [null, [123], [' '], ['one '], ['bad/id'], ['x'.repeat(97)], ['bad\n']];
    const invoke = vi.fn().mockRejectedValueOnce(new Error('offline'));
    for (const list of invalidLists) invoke.mockResolvedValueOnce(list);
    invoke.mockImplementationOnce(async () => {
      thread.closeStarted = outcome === 'closing';
      return outcome === 'gone' ? [] : ['panel'];
    });
    const retry = compileFunction<(id: string) => Promise<boolean>>(functionSource('retryThread'), {
      findThread: () => thread, isLiveThread: () => true, isPersistentThread: () => true,
      findProject: () => ({}), setStatus: vi.fn(),
      invoke: compileFunction(functionSource('invoke'), { invokeNative: invoke, statusController: null }),
      createNativeSessionForThread: create, attachThreadClientAndResolveRecovery: attach,
    });
    for (let attempt = 0; attempt < invalidLists.length + 1; attempt += 1) {
      expect(await retry(thread.id)).toBe(false);
      expect(thread.sessionDiscoveryPending).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
    }
    expect(await retry(thread.id)).toBe(outcome !== 'closing');
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(Array(invalidLists.length + 2).fill('native_session_list'));
    expect(create).toHaveBeenCalledTimes(outcome === 'gone' ? 1 : 0);
    expect(attach).toHaveBeenCalledTimes(outcome === 'closing' ? 0 : 1);
    expect(thread.sessionDiscoveryPending).toBe(outcome === 'closing');
  });

  test.each([true, false])('Retry reattaches after a successful create but failed first attach (pre-admission %s)', async (initial) => {
    const thread = {
      id: 'panel', projectId: 'project', launch: { launchKind: 'shell' },
      status: 'failed', persistentLive: false,
    };
    const create = vi.fn().mockResolvedValueOnce(true).mockRejectedValue(new Error('already exists'));
    const createNativeSessionForThread = compileFunction<(pane: typeof thread, opts?: object) => Promise<unknown>>(
      functionSource('createNativeSessionForThread'), {
        findProject: () => ({}), isLiveThread: () => true, nativeSessionRequest: () => ({}),
        nativeSessionCreatesByProject: new Map(), projectNativeSessionCreateCount: () => 0, invoke: create,
      },
    );
    const attach = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const retry = compileFunction<(id: string) => Promise<boolean>>(functionSource('retryThread'), {
      findThread: () => thread, isLiveThread: () => true, isPersistentThread: () => true, setStatus: vi.fn(),
      createNativeSessionForThread, attachThreadClientAndResolveRecovery: attach,
    });
    if (initial) {
      await createNativeSessionForThread(thread, { mode: 'pre-admission' });
      expect(await attach(thread)).toBe(false);
    } else {
      expect(await retry(thread.id)).toBe(false);
    }
    expect(await retry(thread.id)).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(2);
    thread.persistentLive = false;
    await expect(createNativeSessionForThread(thread)).rejects.toThrow('already exists');
    expect(thread.persistentLive).toBe(false);
  });

  test('attaches disposable PTYs with the Rust sessionId contract', () => {
    const attach = functionSource('attachThreadClient');
    expect(attach).toContain('attachPtyAfterReload({');
    expect(functionSource('attachPtyAfterReload')).toContain('invoke("pty_attach", request)');
    expect(attach).toContain('sessionId: thread.id');
    expect(attach).not.toContain('nativeSessionId');
  });

  test.each([false, true])('preserves the exit observed during attach backoff (session live: %s)', async (live) => {
    vi.useFakeTimers();
    try {
      const thread = { id: 'panel', launch: { launchKind: 'shell' }, term: { write: vi.fn() } };
      const invoke = vi.fn(async (command: string) => {
        if (command === 'native_session_list') return live ? [thread.id] : [];
        throw new Error("thread 'panel' already running");
      });
      const noop = () => undefined;
      const shared = {
        invoke, state: { threads: [thread] }, syncThreadPaneMetadata: noop,
        refreshSidebar: noop, refreshTabs: noop, saveWorkspaceSoon: noop,
      };
      const attach = compileFunction<(pane: typeof thread) => Promise<boolean>>(
        functionSource('attachThreadClient'), {
          ...shared, isLiveThread: compileFunction(functionSource('isLiveThread'), shared),
          ensureThreadPtyController: noop, attentionTracker: { forget: noop },
          syncThreadAttentionChrome: noop,
          attachPtyAfterReload: compileFunction(functionSource('attachPtyAfterReload'), {
            invoke, PTY_ATTACH_RETRY_DELAYS_MS: [120],
          }),
        },
      );
      const exit = compileFunction<(payload: object) => Promise<boolean>>(
        functionSource('handlePtyExit'), {
          ...shared, findThread: () => thread, clearThreadAttention: noop,
          isPersistentThread: compileFunction(functionSource('isPersistentThread')),
        },
      );

      const starting = attach(thread);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await expect(exit({ thread_id: thread.id, generation: 7, code: 0 })).resolves.toBe(true);
      await vi.runAllTimersAsync();
      await expect(starting).resolves.toBe(false);
      expect(invoke.mock.calls.map(([name]) => name)).toEqual(['pty_attach', 'native_session_list']);
      expect(thread).toMatchObject({
        startInFlight: false, exitDuringStart: false, ptyStarted: false,
        status: live ? 'failed' : 'exited', exitCode: 0, persistentLive: live,
      });
      expect(thread.term.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  function pendingTerminalCall<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
  }

  function closeRace(replies: Record<string, () => Promise<unknown>>, overrides: Record<string, unknown> = {}) {
    const thread: Record<string, any> = {
      id: 'pane', projectId: 'p', kind: 'shell', launch: { launchKind: 'shell' },
      status: 'running', persistentLive: true, ptyStarted: false, metricsGeneration: 0,
    };
    const state = { threads: [thread], projects: [{ id: 'p', root: '/project' }], openFiles: [] };
    const invoke = vi.fn(async (command: string, _args?: unknown) => replies[command]?.() ?? true);
    const noop = () => undefined;
    const saveWorkspaceSoon = vi.fn();
    const mountTerminal = vi.fn((pane: typeof thread) => {
      expect(state.threads).toContain(pane);
      expect(pane.terminalController).toBeNull();
      pane.pane = { status: pane.status };
    });
    const deps = {
      mountTerminal,
      state, invoke, saveWorkspaceSoon, saveWorkspaceNow: noop, setStatus: noop,
      createNativeSessionForThread: () => invoke('native_session_create'),
      attachThreadClientAndResolveRecovery: () => invoke('pty_attach'),
      attentionTracker: { forget: noop }, syncThreadAttentionChrome: noop, clearThreadAttention: noop,
      ensureThreadPtyController: noop, syncThreadPaneMetadata: noop, refreshTabs: noop, refreshSidebar: noop,
      PTY_ATTACH_RETRY_DELAYS_MS: [120], forgetThreadInSets: noop, detachThreadPane: noop,
      renderPaneWorkspace: noop, projectNativeSessionCreateCount: () => 0,
      fileNavigationInFlight: false, fileDecisionInFlight: false, guardDirtyFiles: () => true,
      closingNativeProjectRoots: new Set(), beginWorkspaceSaveCriticalSection: noop,
      flushWorkspaceSaveCriticalSection: async () => { throw new Error('write denied'); },
      finishWorkspaceSaveCriticalSection: noop, syncProjectBrowser: noop, filesPanes: new Map(),
      covenDiscovery: {}, PsycheSessions: { invalidateCovenRequests: noop },
      ...overrides,
    };
    const functions = [
      'findThread', 'findProject', 'isPersistentThread', 'isLiveThread', 'stopThreadPty',
      'attachThreadClient', 'attachPtyAfterReload', 'handlePtyExit', 'settlePaneAfterFailedClose',
      'closeThread', 'removeProject', 'retryThread',
    ].map(functionSource).join('\n');
    const api: {
      attachThreadClient: (pane: typeof thread) => Promise<boolean>;
      handlePtyExit: (payload: object) => Promise<boolean>;
      closeThread: (id: string) => Promise<boolean>;
      removeProject: (id: string) => Promise<boolean>;
      retryThread: (id: string) => Promise<boolean>;
    } = Function(...Object.keys(deps), '"use strict";\n' + functions +
      '\nreturn { attachThreadClient, handlePtyExit, closeThread, removeProject, retryThread };')(...Object.values(deps));
    return { ...api, mountTerminal, thread, state, invoke, saveWorkspaceSoon };
  }

  test('arms tmux startup handling only on a successful attach and reattach', async () => {
    const markPtyStarted = vi.fn(async () => true);
    let generation = 20;
    const h = closeRace({ pty_attach: async () => ({ generation: ++generation }) }, {
      ensureThreadPtyController: () => ({ prepareForPtyStart: () => generation, markPtyStarted }),
    });
    expect(await h.attachThreadClient(h.thread)).toBe(true);
    h.thread.ptyStarted = false;
    expect(await h.attachThreadClient(h.thread)).toBe(true);
    expect(markPtyStarted.mock.calls).toEqual([[20, 21, 'tmux'], [21, 22, 'tmux']]);
  });

  test('rollback restores the exited terminal and its Retry menu without restarting a stopped shell', async () => {
    const h = closeRace({});
    const dispose = vi.fn();
    const oldPane = { status: 'running' };
    Object.assign(h.thread, {
      pane: oldPane, terminalController: { dispose }, ptyStarted: true, ptyGeneration: 7,
    });
    expect(await h.removeProject('p')).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(h.mountTerminal).toHaveBeenCalledExactlyOnceWith(h.thread);
    expect(h.thread.pane).not.toBe(oldPane);
    expect(h.thread.pane).toEqual({ status: 'exited' });
    expect(h.invoke.mock.calls.map(([name]) => name)).toEqual(['native_session_stop', 'pty_stop']);
    expect(await h.retryThread('pane')).toBe(true);
    expect(h.invoke.mock.calls.slice(-2).map(([name]) => name)).toEqual(['native_session_create', 'pty_attach']);
  });

  test('a pane that cannot be remounted does not hold the save section open after rollback', async () => {
    const finish = vi.fn();
    const h = closeRace({}, {
      mountTerminal: () => { throw new Error('no host element'); },
      finishWorkspaceSaveCriticalSection: finish,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      Object.assign(h.thread, {
        pane: { status: 'running' }, terminalController: { dispose: () => undefined },
        ptyStarted: true, ptyGeneration: 7,
      });
      expect(await h.removeProject('p')).toBe(false);
      expect(finish).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not restore a terminal pane'));
      expect(h.state.threads).toContain(h.thread);
    } finally {
      warn.mockRestore();
    }
  });

  test('rollback forgets an exit that arrived while Stop was waiting', async () => {
    const stop = pendingTerminalCall<void>();
    const h = closeRace({ pty_stop: () => stop.promise });
    Object.assign(h.thread, {
      pane: { status: 'running' }, terminalController: { dispose: () => undefined },
      ptyStarted: true, ptyGeneration: 7,
    });
    const removing = h.removeProject('p');
    await vi.waitFor(() => expect(h.invoke.mock.calls.map(([name]) => name)).toContain('pty_stop'));
    await h.handlePtyExit({ thread_id: 'pane', generation: 7, code: 0 });
    stop.resolve();
    expect(await removing).toBe(false);
    expect(h.thread.exitDuringClose ?? null).toBeNull();
  });

  test.each([false, true])('Stop cancels discovery before Retry can launch a session (refused: %s)', async (refused) => {
    const list = pendingTerminalCall<string[]>();
    const h = closeRace({
      native_session_list: () => list.promise,
      native_session_stop: async () => { if (refused) throw new Error('refused'); },
    });
    Object.assign(h.thread, { status: 'failed', sessionDiscoveryPending: true });
    const retry = h.retryThread('pane');
    const close = h.closeThread('pane');
    list.resolve([]);
    expect(await retry).toBe(false);
    expect(await close).toBe(!refused);
    const commands = () => h.invoke.mock.calls.map(([command]) => command);
    expect(commands()).not.toContain('native_session_create');
    expect(commands()).not.toContain('pty_attach');
    if (refused) {
      expect(h.thread.sessionDiscoveryPending).toBe(true);
      expect(await h.retryThread('pane')).toBe(true);
      expect(commands().slice(-3)).toEqual(['native_session_list', 'native_session_create', 'pty_attach']);
    }
  });

  test.each([7, 8])('a refused close retains only the early exit for the acknowledged generation %s', async (generation) => {
    const attach = pendingTerminalCall<{ generation: number }>();
    const stop = pendingTerminalCall<void>();
    const h = closeRace({
      pty_attach: () => attach.promise, native_session_stop: () => stop.promise,
      native_session_list: async () => ['pane'],
    });
    const starting = h.attachThreadClient(h.thread);
    const closing = h.closeThread('pane');
    await h.handlePtyExit({ thread_id: 'pane', generation: 7, code: 0 });
    await h.handlePtyExit({ thread_id: 'pane', generation: 6, code: 1 });
    stop.reject(new Error('refused'));
    expect(await closing).toBe(false);
    attach.resolve({ generation });
    expect(await starting).toBe(generation === 8);
    expect(h.thread).toMatchObject(generation === 8
      ? { status: 'running', ptyStarted: true, ptyGeneration: 8 }
      : { status: 'failed', ptyStarted: false, persistentLive: true, exitCode: 0 });
  });

  test('an exit after attachment acknowledgement but before Stop refusal rechecks the session', async () => {
    const stop = pendingTerminalCall<void>();
    const h = closeRace({
      pty_attach: async () => ({ generation: 7 }), native_session_stop: () => stop.promise,
      native_session_list: async () => [],
    });
    const starting = h.attachThreadClient(h.thread);
    const closing = h.closeThread('pane');
    expect(await starting).toBe(false);
    await h.handlePtyExit({ thread_id: 'pane', generation: 7, code: 0 });
    stop.reject(new Error('refused'));
    expect(await closing).toBe(false);
    expect(h.thread).toMatchObject({ status: 'exited', persistentLive: false, exitCode: 0 });
  });

  test.each(['acknowledged', 'pending', 'backoff', 'current'])('replacement compares early exits to its own attachment (%s)', async (order) => {
    vi.useFakeTimers();
    try {
      const first = pendingTerminalCall<{ generation: number }>();
      const second = pendingTerminalCall<{ generation: number }>();
      let attempts = 0;
      const h = closeRace({
        pty_attach: async () => {
          if (++attempts === 1) return first.promise;
          if (order === 'backoff' && attempts === 2) throw new Error("thread 'pane' cleanup in progress");
          return second.promise;
        },
        native_session_list: async () => ['pane'],
      });
      const prior = h.attachThreadClient(h.thread);
      if (order !== 'pending') {
        first.resolve({ generation: 7 });
        expect(await prior).toBe(true);
      }
      expect(await h.removeProject('p')).toBe(false);
      h.thread.persistentLive = true;
      const replacement = h.attachThreadClient(h.thread);
      await vi.advanceTimersByTimeAsync(0);
      const current = order === 'current';
      await h.handlePtyExit({ thread_id: 'pane', generation: current ? 8 : 7, code: 0 });
      if (order === 'pending') {
        first.resolve({ generation: 7 });
        expect(await prior).toBe(false);
      }
      await vi.runAllTimersAsync();
      second.resolve({ generation: 8 });
      expect(await replacement).toBe(!current);
      expect(h.thread).toMatchObject(current
        ? { status: 'failed', ptyStarted: false, exitCode: 0 }
        : { status: 'running', ptyStarted: true, ptyGeneration: 8 });
      expect(h.invoke).not.toHaveBeenCalledWith('pty_stop', expect.objectContaining({ generation: 8 }));
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([false, true])('closing retires pending exit discovery even after removal rollback (%s)', async (rollback) => {
    const list = pendingTerminalCall<string[]>();
    const h = closeRace({ native_session_list: () => list.promise });
    Object.assign(h.thread, { ptyGeneration: 7, ptyStarted: true });
    const exit = h.handlePtyExit({ thread_id: 'pane', generation: 7, code: 0 });
    if (rollback) expect(await h.removeProject('p')).toBe(false);
    else expect(await h.closeThread('pane')).toBe(true);
    list.resolve(['pane']);
    expect(await exit).toBe(false);
    expect(h.saveWorkspaceSoon).not.toHaveBeenCalled();
    if (rollback) expect(h.thread).toMatchObject({ status: 'exited', persistentLive: false });
    else expect(h.state.threads).toHaveLength(0);
  });

  test.each(['success', 'failure', 'backoff'])('rollback retires pre-stop attachment (%s)', async (result) => {
    vi.useFakeTimers();
    try {
      const first = pendingTerminalCall<{ generation: number }>();
      let calls = 0;
      const h = closeRace({ pty_attach: async () => ++calls === 1 ? first.promise : { generation: 9 } });
      const starting = h.attachThreadClient(h.thread);
      if (result === 'backoff') {
        first.reject(new Error("thread 'pane' already running"));
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);
      }
      expect(await h.removeProject('p')).toBe(false);
      expect(h.state.threads).toEqual([h.thread]);
      expect(h.thread).toMatchObject({ status: 'exited', persistentLive: false, startInFlight: false });
      if (result === 'success') first.resolve({ generation: 7 });
      else if (result === 'failure') first.reject(new Error('refused'));
      await vi.runAllTimersAsync();
      expect(await starting).toBe(false);
      expect(calls).toBe(1);
      expect(h.thread).toMatchObject({ status: 'exited', ptyStarted: false });
      if (result === 'success') {
        expect(h.invoke).toHaveBeenCalledWith('pty_stop', expect.objectContaining({ threadId: 'pane', generation: 7 }));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([true, false])('a failed close reconciles a matching exit (session live %s)', async (live) => {
    const thread = {
      id: 'panel', launch: { launchKind: 'shell' }, status: 'running', ptyStarted: true, ptyGeneration: 41,
    };
    let failStop!: (error: Error) => void;
    const stop = new Promise<void>((_resolve, reject) => { failStop = reject; });
    const noop = () => undefined;
    const shared = {
      state: { threads: [thread] }, findThread: () => thread, setStatus: noop,
      invoke: (command: string) => command === 'native_session_stop' ? stop : (live ? ['panel'] : []),
      isPersistentThread: compileFunction(functionSource('isPersistentThread')),
      clearThreadAttention: noop, refreshSidebar: noop, refreshTabs: noop,
      syncThreadPaneMetadata: noop, saveWorkspaceSoon: noop,
    };
    const exit = compileFunction<(payload: object) => Promise<boolean>>(functionSource('handlePtyExit'), shared);
    const close = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
      ...shared, handlePtyExit: exit,
      settlePaneAfterFailedClose: compileFunction(functionSource('settlePaneAfterFailedClose'), shared),
    });
    const closing = close(thread.id);
    await exit({ thread_id: thread.id, generation: 41, code: 0 });
    await exit({ thread_id: thread.id, generation: 40, code: 1 });
    failStop(new Error('stop failed'));
    await expect(closing).resolves.toBe(false);
    expect(thread).toMatchObject({
      status: live ? 'failed' : 'exited', persistentLive: live, ptyStarted: false, ptyGeneration: null, exitCode: 0,
    });
  });

  test.each(['refused', 'attached'])(
    'a close that fails during an attach leaves the pane retryable (attach %s)',
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const thread: Record<string, any> = {
          id: 'panel', name: 'panel', launch: { launchKind: 'shell' },
        };
        let settleAttach: (value?: unknown) => void = () => undefined;
        let failClose: (error: unknown) => void = () => undefined;
        let attaches = 0;
        const invoke = vi.fn((command: string) => {
          if (command === 'pty_attach') {
            attaches += 1;
            if (attaches > 1) return Promise.resolve({ generation: 9 });
            if (outcome === 'refused') return Promise.reject("thread 'panel' already running");
            return new Promise((resolve) => { settleAttach = resolve; });
          }
          if (command === 'native_session_stop') {
            return new Promise((_resolve, reject) => { failClose = reject; });
          }
          return Promise.resolve(true);
        });
        const noop = () => undefined;
        const shared = {
          invoke, state: { threads: [thread] }, syncThreadPaneMetadata: noop,
          refreshSidebar: noop, refreshTabs: noop, saveWorkspaceSoon: noop, setStatus: noop,
          findThread: () => thread, findProject: () => null, setProjectStatus: noop,
          noteStatusActivity: noop,
        };
        const isLiveThread = compileFunction(functionSource('isLiveThread'), shared);
        const isPersistentThread = compileFunction(functionSource('isPersistentThread'));
        const attach = compileFunction<(pane: typeof thread) => Promise<boolean>>(
          functionSource('attachThreadClient'), {
            ...shared, isLiveThread,
            ensureThreadPtyController: noop, attentionTracker: { forget: noop },
            syncThreadAttentionChrome: noop,
            stopThreadPty: compileFunction(functionSource('stopThreadPty'), shared),
            attachPtyAfterReload: compileFunction(functionSource('attachPtyAfterReload'), {
              invoke, PTY_ATTACH_RETRY_DELAYS_MS: [120],
            }),
          },
        );
        const close = compileFunction<(id: string) => Promise<boolean>>(
          functionSource('closeThread'), {
            ...shared, isPersistentThread,
            settlePaneAfterFailedClose: compileFunction(
              functionSource('settlePaneAfterFailedClose'), { ...shared, isPersistentThread },
            ),
          },
        );
        const retry = compileFunction<(id: string) => Promise<boolean>>(
          functionSource('retryThread'), {
            ...shared, isLiveThread, isPersistentThread,
            attachThreadClientAndResolveRecovery: attach,
          },
        );

        const starting = attach(thread);
        await vi.advanceTimersByTimeAsync(0);
        const closing = close(thread.id);
        await vi.advanceTimersByTimeAsync(0);
        settleAttach({ generation: 4 });
        await vi.runAllTimersAsync();
        await expect(starting).resolves.toBe(false);
        expect(attaches).toBe(1);
        failClose('failed to run tmux');
        await expect(closing).resolves.toBe(false);

        expect(thread).toMatchObject({
          closeStarted: false, startInFlight: false, spawning: false, stopRequested: false,
          status: 'failed', persistentLive: true,
        });
        await expect(retry(thread.id)).resolves.toBe(true);
        expect(thread).toMatchObject({ status: 'running', ptyGeneration: 9 });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('a close that fails while the attach is still waiting does not disturb it', async () => {
    const thread: Record<string, any> = {
      id: 'panel', status: 'starting', spawning: true, startInFlight: true, ptyStarted: false,
      launch: { launchKind: 'shell' },
    };
    const settle = compileFunction<(pane: typeof thread) => void>(
      functionSource('settlePaneAfterFailedClose'), {
        isPersistentThread: () => true, syncThreadPaneMetadata: () => undefined,
        refreshSidebar: () => undefined, refreshTabs: () => undefined,
      },
    );
    settle(thread);
    expect(thread).toMatchObject({ status: 'starting', spawning: true, startInFlight: true });
    Object.assign(thread, { status: 'running', startInFlight: false, ptyStarted: true });
    settle(thread);
    expect(thread.status).toBe('running');
    // Restored, and closed before its first attach began: Retry must work.
    thread.ptyStarted = false;
    settle(thread);
    expect(thread).toMatchObject({ status: 'failed', persistentLive: true });
  });

  describe('a workspace that was not restored', () => {
    const savedWorkspace = {
      projects: [{ id: 'project', root: '/repo' }], sessions: [{ id: 'panel' }],
      activeProjectId: 'project',
    };

    // Runs the shipped boot, load, save and page-hide code against one stored
    // document, so a lost pane shows up as a changed document.
    function bootRuntime(answers: Record<string, () => unknown> = {}, realModel = false) {
      const observedDiscovery = vi.fn();
      const disk = { document: savedWorkspace as Record<string, any> };
      const notice = { hidden: true };
      const noticeText = { textContent: 'unsaved' };
      const retryButton = { textContent: 'Retry save' };
      const invoke = vi.fn(async (command: string, args?: Record<string, any>) => {
        if (answers[command]) return answers[command]();
        if (command === 'workspace_load') return disk.document;
        if (command === 'workspace_save') disk.document = args?.workspace;
        if (command === 'native_session_list') return ['panel'];
        return true;
      });
      const state = {
        env: {}, projects: [] as unknown[], threads: [] as unknown[], activeProjectId: null,
      };
      const declared = mainSource.match(/^ {2}var isRestoringWorkspace = [^;]+;$/gm);
      const sources = [
        'queueWorkspaceSave', 'saveWorkspaceNow', 'readSavedWorkspace', 'boot',
        'handleVisibilityChange', 'retryWorkspaceSave', 'setWorkspaceNotRestored', 'handleBootFailure',
        'restoreSavedProjects', 'openAddProjectWhenEmpty',
      ].map(functionSource).join('\n');
      const noop = () => undefined;
      const openAddProject = vi.fn();
      const dependencies: Record<string, unknown> = {
        openAddProject,
        invoke, state, workspaceSaveNotice: notice, workspaceSaveNoticeText: noticeText,
        WORKSPACE_SAVE_NOTICE: { text: 'unsaved', action: 'Retry save' },
        workspaceSaveRetry: retryButton, showBootError: noop,
        workspaceModel: () => realModel ? workspaceModel : ({ sanitizeWorkspaceV3: (value: any) => (value?.invalid ? null : value) }),
        makeProjectId: () => 'replacement',
        buildPersistedWorkspace: () => ({
          ...(realModel ? { version: 3, paneLayouts: [] } : {}),
          projects: state.projects, sessions: state.threads,
        }),
        sanitizeSavedProject: (project: object) => ({ ...project }),
        canonicalProjectPath: async (root: string) => {
          if (root === '/offline') return null;
          return root === '/alias' ? '/repo' : root;
        },
        migrateProjectRoot: (project: object, _old: string, root: string) => ({ ...project, root }),
        mergeRestoredProject: noop,
        restorePersistedSessions: async (saved: any, liveIds: string[] | null) => {
          answers.restorePersistedSessions?.();
          observedDiscovery(liveIds);
          state.threads = saved.sessions.filter((session: { projectId?: string }) =>
            !session.projectId || state.projects.some((project) => (project as { id: string }).id === session.projectId),
          );
        },
        legacyWorkspaceMigration: { projectsPreserved: false },
        LEGACY_WORKSPACE_STATE_KEY: 'legacy', localStorage: { getItem: () => null },
        settings: { maxProjects: 5 }, HARD_MAX_PROJECTS: 10, document: { hidden: true },
        statusController: null, refreshStatusController: null, setStatus: noop, toast: noop,
        installTerminalImageDrop: async () => undefined, flushDeferredStatusMessages: noop,
        activeProject: () => null, refreshProjectWorktrees: async () => undefined,
        currentBrowserTab: () => null, navigateBrowser: noop, renderPaneWorkspace: noop,
        refreshSidebar: noop, refreshTabs: noop, renderBrowserTabs: noop, syncProjectBrowser: noop,
        loadAgentSkills: noop, startCovenPolling: noop, stopCovenPolling: noop,
        installAgentControlUi: noop, setInterval: () => 1, clearInterval: noop,
        refreshVisiblePaneMetrics: noop, syncPaneMetricsVisibility: noop, syncAllPtyVisibility: noop,
      };
      const page = Function(...Object.keys(dependencies), `"use strict";
        ${(declared ?? []).join('\n')}
        var saveWorkspaceTimer = 0, workspaceSaveCriticalSection = null, paneMetricsPollTimer = 0;
        var workspaceSaveQueue = Promise.resolve();
        ${sources}
        return {
          start: (env) => boot(env).catch(handleBootFailure),
          boot, saveWorkspaceNow, retryWorkspaceSave, hide: handleVisibilityChange,
        };`,
      )(...Object.values(dependencies)) as {
        boot: (env: object) => Promise<void>;
        start: (env: object) => Promise<void>;
        saveWorkspaceNow: () => Promise<unknown>;
        retryWorkspaceSave: () => Promise<unknown>;
        hide: () => void;
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      return { page, disk, notice, noticeText, retryButton, settle, invoke, state, openAddProject, observedDiscovery };
    }

    test.each([
      { roots: ['/offline'], available: [] },
      { roots: ['/repo', '/offline'], available: ['/repo'] },
      { roots: ['/a', '/b', '/c', '/d', '/e', '/f'], available: ['/a', '/b', '/c', '/d', '/e'] },
    ])('protects the full document when only $available can reopen from $roots', async ({ roots, available }) => {
      const { page, disk, notice, noticeText, retryButton, settle, invoke, openAddProject } = bootRuntime();
      const original = {
        ...savedWorkspace,
        projects: roots.map((root, i) => ({ id: 'p' + i, root })),
        sessions: [{ id: 'panel', projectId: 'p' + (roots.length - 1) }],
      };
      disk.document = original;
      await page.boot({});
      expect(invoke).toHaveBeenCalledWith('native_project_reconcile', expect.objectContaining({ roots: available }));
      // Even with no project reopened, the notice stays in view: the saved
      // projects are not gone, and Add a project would cover what to do.
      expect(openAddProject).not.toHaveBeenCalled();
      page.hide();
      await settle();
      expect(disk.document).toBe(original);
      expect(notice.hidden).toBe(false);
      expect(noticeText.textContent).toContain('project limit');
      expect(retryButton.textContent).toBe('Replace saved workspace');
      await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
      await page.retryWorkspaceSave();
      expect(disk.document.projects.map((p: { root: string }) => p.root)).toEqual(available);
      expect(disk.document.sessions).toEqual([]);
      expect(notice.hidden).toBe(true);
    });

    test.each(['sessions', 'filesPanes'])('protects %s owned by a merged project alias', async (kind) => {
      const { page, disk, notice, noticeText, settle, invoke } = bootRuntime();
      const original = workspaceModel.sanitizeWorkspaceV3({
        version: 3,
        activeProjectId: 'alias',
        projects: [{ id: 'project', root: '/repo' }, { id: 'alias', root: '/alias' }],
        sessions: kind === 'sessions'
          ? [{ id: 'panel', projectId: 'alias', worktreePath: '/alias', launchKind: 'shell' }]
          : [],
        filesPanes: kind === 'filesPanes'
          ? [{ id: 'files', projectId: 'alias', workspaceRoot: '/alias' }]
          : [],
      });
      expect(original[kind]).toHaveLength(1);
      disk.document = original;
      await page.boot({});
      page.hide();
      await settle();
      expect(disk.document).toBe(original);
      expect(notice.hidden).toBe(false);
      expect(noticeText.textContent).toContain('duplicate paths');
      expect(invoke).toHaveBeenCalledWith('native_project_reconcile', expect.objectContaining({ roots: ['/repo'] }));
      expect(invoke.mock.calls.some(([name]) => name === 'workspace_save')).toBe(false);
      await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
    });

    test.each(['session', 'files', 'duplicate projects'])('holds a lossy restore of %s', async (damage) => {
      const { page, disk, notice, invoke, state } = bootRuntime({}, true);
      const original = {
        version: 3,
        projects: [{ id: 'a', root: '/repo' }, { id: damage === 'duplicate projects' ? 'a' : 'b', root: '/second' }],
        sessions: [
          { id: 'one', projectId: 'a', worktreePath: damage === 'duplicate projects' ? '/second' : '/repo', launchKind: 'shell' },
          ...(damage === 'session' ? [{ id: 'lost', projectId: 'b', worktreePath: '/second', launchKind: 'coven-attach', recoveryRequired: true }] : []),
        ],
        filesPanes: damage === 'files' ? [{ id: 'invalid', projectId: 'b' }] : [],
        paneLayouts: [],
      };
      disk.document = original;
      await page.boot({});
      expect(disk.document).toBe(original);
      expect(notice.hidden).toBe(false);
      expect(invoke.mock.calls.some(([name]) => name === 'workspace_save')).toBe(false);
      if (damage === 'duplicate projects') expect(state.threads).toEqual([]);
    });

    test('a remapped first root cannot claim panes on a later canonical root', async () => {
      const { page, disk, notice, state } = bootRuntime({}, true);
      const original = {
        version: 3, projects: [{ id: 'a', root: '/alias' }, { id: 'b', root: '/repo' }],
        sessions: [{ id: 'one', projectId: 'a', worktreePath: '/alias', launchKind: 'shell' }],
        filesPanes: [{ id: 'two', projectId: 'a', workspaceRoot: '/alias' }], paneLayouts: [],
      };
      disk.document = original;
      await page.boot({});
      expect(state.threads).toEqual([]);
      expect(notice.hidden).toBe(false);
      expect(disk.document).toBe(original);
    });

    test('startup distinguishes failed discovery from a confirmed empty server', async () => {
      const failed = bootRuntime({ native_session_list: () => Promise.reject(new Error('unavailable')) });
      const empty = bootRuntime({ native_session_list: () => [] });
      await failed.page.boot({});
      await empty.page.boot({});
      expect(failed.observedDiscovery).toHaveBeenCalledWith(null);
      expect(empty.observedDiscovery).toHaveBeenCalledWith([]);
    });

    test('a pending session list cannot authorize a new pane or satisfy a durable save', async () => {
      let resume!: (ids: string[]) => void;
      const { page, state, settle, disk, invoke } = bootRuntime({
        native_session_list: () => new Promise<string[]>((resolve) => { resume = resolve; }),
      });
      const boot = page.boot({});
      await settle();
      expect(invoke.mock.calls.at(-1)?.[0]).toBe('native_session_list');
      const makeThreadId = vi.fn();
      const create = compileFunction<(opts: object) => Promise<unknown>>(functionSource('createThread'), {
        state, makeThreadId, setStatus: vi.fn(), activeProject: () => state.projects[0],
      });
      await expect(create({})).resolves.toBeNull();
      expect(makeThreadId).not.toHaveBeenCalled();
      await expect(page.saveWorkspaceNow()).rejects.toThrow(/restor/);
      resume([]);
      await boot;
      expect(disk.document.sessions).toEqual(savedWorkspace.sessions);
    });

    test.each([
      ['ensureFilesPane', null],
      ['createBrowserPane', null],
      ['openOrFocusGitPane', null],
      ['openAddProject', undefined],
    ] as const)('refuses %s before changing a workspace still being restored', async (name, refusal) => {
      const setStatus = vi.fn();
      const invoke = vi.fn();
      const project = { id: 'project', root: '/repo', nativeAuthorityReady: true };
      const action = compileFunction<(...args: unknown[]) => unknown>(functionSource(name), {
        state: { workspaceRestorePending: true }, setStatus, invoke,
        activeProject: () => project, findProject: () => project,
      });
      expect(await action({ project }, '/repo')).toBe(refusal);
      expect(invoke).not.toHaveBeenCalled();
      expect(setStatus).toHaveBeenCalledWith(expect.stringContaining('restor'), 'warn');
    });

    test('a close during startup returns before stopping a restored session', async () => {
      const findThread = vi.fn();
      const setStatus = vi.fn();
      const close = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
        state: { workspaceRestorePending: true }, findThread, setStatus,
      });
      await expect(close('one')).resolves.toBe(false);
      expect(findThread).not.toHaveBeenCalled();
      expect(setStatus).toHaveBeenCalledWith(expect.stringMatching(/recover/), 'warn');
    });

    test.each([true, false])('failed discovery protects saved linked worktree state (linked %s)', async (linked) => {
      const state = { workspaceRestorePending: true, workspaceNotRestored: false };
      const project = {
        root: '/repo', selectedWorktreePath: linked ? '/linked' : '/repo',
        worktrees: [{ path: '/repo' }, ...(linked ? [{ path: '/linked', collapsed: true }] : [])],
      };
      await workspaceEntry.refreshProjectWorktrees(project, undefined, {
        state, activeWorkspaceRoot: () => '/repo', refreshSidebar: vi.fn(), refreshCovenSessions: vi.fn(),
        worktreeRefreshGenerations: new Map(),
        invoke: async () => { throw new Error('transient git failure'); },
        assignSelectedWorktreePath: vi.fn(), mergeWorktreePresentationState: compileFunction(functionSource('mergeWorktreePresentationState')),
      });
      expect(state.workspaceNotRestored).toBe(linked);
    });

    test('replacement blocks destructive closes and records edits made during its write', async () => {
      let finish!: () => void;
      let writes = 0;
      const { page, state, settle, notice } = bootRuntime({
        workspace_load: () => { throw new Error('invalid'); },
        workspace_save: () => ++writes === 1 ? new Promise<void>((resolve) => { finish = resolve; }) : true,
      });
      await page.boot({});
      const saving = page.retryWorkspaceSave();
      await settle();
      const destroy = vi.fn();
      const findThread = vi.fn();
      const deps = {
        state, findThread, setStatus: vi.fn(), destroyingWindow: false,
        fileDecisionInFlight: null, fileNavigationInFlight: false, closeRequestInFlight: false,
        currentWindow: { destroy }, guardDirtyFiles: async () => true, restoreFileEditorFocus: vi.fn(),
      };
      const closePane = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), deps);
      const closeWindow = compileFunction<(event: object) => Promise<void>>(functionSource('handleWindowCloseRequested'), deps);
      await expect(closePane('one')).resolves.toBe(false);
      expect(findThread).not.toHaveBeenCalled();
      await closeWindow({ preventDefault: vi.fn() });
      expect(destroy).not.toHaveBeenCalled();
      const saveSoon = compileFunction<() => void>(functionSource('saveWorkspaceSoon'), {
        state, isRestoringWorkspace: true, workspaceSaveQueue: Promise.resolve(),
      });
      state.projects.push({ id: 'edited', root: '/new' });
      saveSoon();
      finish();
      await saving;
      expect(writes).toBe(2);
      expect(notice.hidden).toBe(true);
    });

    test('merging a canonical alias alone still allows automatic saves', async () => {
      const { page, disk, notice } = bootRuntime();
      disk.document = { ...savedWorkspace, projects: [...savedWorkspace.projects, { id: 'alias', root: '/alias' }] };
      await page.boot({});
      expect(notice.hidden).toBe(true);
      expect(disk.document.projects).toHaveLength(1);
      await expect(page.saveWorkspaceNow()).resolves.toBe(true);
    });

    test('is not overwritten when the page goes away before it loads', async () => {
      const { page, disk, settle } = bootRuntime();
      page.hide();
      await settle();
      expect(disk.document).toBe(savedWorkspace);

      await page.boot({});
      expect(disk.document.sessions).toEqual(savedWorkspace.sessions);
    });

    test.each(['native_project_reconcile', 'restorePersistedSessions'])(
      'is not overwritten, and says so, when boot fails in %s',
      async (step) => {
        const fail = () => { throw new Error('boot step failed'); };
        const { page, disk, notice, noticeText, retryButton, settle } = bootRuntime(
          { [step]: fail },
        );
        await page.start({});
        expect(notice.hidden).toBe(false);
        expect(noticeText.textContent).toContain('was not restored');
        expect(retryButton.textContent).toBe('Replace saved workspace');
        await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
        page.hide();
        await settle();
        expect(disk.document).toBe(savedWorkspace);
      },
    );

    test('stays protected when replacing it fails', async () => {
      let full = true;
      const { page, notice, noticeText, retryButton } = bootRuntime({
        workspace_load: () => { throw new Error('parse workspace'); },
        workspace_save: () => { if (full) throw new Error('no space left'); return true; },
      });
      await page.start({});
      await expect(page.retryWorkspaceSave()).rejects.toThrow('no space left');
      expect(retryButton.textContent).toBe('Replace saved workspace');
      await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
      full = false;
      await page.retryWorkspaceSave();
      expect(notice.hidden).toBe(true);
      expect(retryButton.textContent).toBe('Retry save');
      expect(noticeText.textContent).toBe('unsaved');
      await expect(page.saveWorkspaceNow()).resolves.toBe(true);
    });

    test('stays protected while it is being replaced', async () => {
      const writes: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
      const { page, notice } = bootRuntime({
        workspace_load: () => { throw new Error('parse workspace'); },
        workspace_save: () => new Promise((resolve, reject) => { writes.push({ resolve, reject }); }),
      });
      const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
      await page.start({});
      const first = page.retryWorkspaceSave();
      await tick();
      // A second click, an edit and a pane close, while the first is on its way.
      const second = page.retryWorkspaceSave();
      await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
      expect(writes).toHaveLength(1);
      writes[0].reject(new Error('no space left'));
      await expect(first).rejects.toThrow('no space left');
      await tick();
      expect(writes).toHaveLength(2);
      await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
      writes[1].resolve(true);
      await expect(second).resolves.toBe(true);
      expect(notice.hidden).toBe(true);
      const later = page.saveWorkspaceNow();
      await tick();
      writes[2].resolve(true);
      await expect(later).resolves.toBe(true);
    });

    test('is offered for replacement by the button in the notice', () => {
      const wiring = mainSource.slice(mainSource.indexOf('workspaceSaveRetry.addEventListener("click"'));
      expect(wiring.slice(0, wiring.indexOf('});'))).toContain('retryWorkspaceSave()');
      expect(mainSource).toContain('invoke("app_environment").then(boot).catch(handleBootFailure);');
    });

    test('still lets a pane close', async () => {
      const thread = { id: 'panel', kind: 'terminal', projectId: 'project', metricsGeneration: 0, startInFlight: true };
      const noop = () => undefined;
      const state = { threads: [thread], activeThreadId: null, workspaceNotRestored: true };
      const close = compileFunction<(id: string) => Promise<boolean>>(functionSource('closeThread'), {
        state, findThread: () => thread, isPersistentThread: () => false, noteStatusActivity: noop,
        detachThreadPane: noop, resolvePaneFocusSuccessor: noop, paneLayoutForThread: noop,
        renderPaneWorkspace: noop, refreshSidebar: noop, refreshTabs: noop, attentionTracker: { forget: noop },
        saveWorkspaceNow: async () => { throw new Error('nothing was saved'); },
      });
      await expect(close(thread.id)).resolves.toBe(true);
      expect(state.threads).toEqual([]);
    });

    test('does not let a project be removed, before any session is stopped', async () => {
      const setStatus = vi.fn();
      // Every other dependency is missing on purpose: the refusal comes first.
      const remove = compileFunction<(id: string) => Promise<boolean>>(functionSource('removeProject'), {
        findProject: () => ({ name: 'project' }), state: { workspaceNotRestored: true }, setStatus,
      });
      await expect(remove('project')).resolves.toBe(false);
      expect(setStatus).toHaveBeenCalledWith(expect.stringContaining('cannot be closed'), 'error');
    });

    test.each([
      ['cannot be read', () => { throw new Error('parse workspace'); }],
      ['is refused by the page', () => ({ invalid: true })],
    ])('is replaced only when the user asks, if it %s', async (_name, load) => {
      const { page, disk, notice, noticeText, settle } = bootRuntime({ workspace_load: load });
      await page.boot({});
      // A caller that needs a durable record learns that there is none.
      await expect(page.saveWorkspaceNow()).rejects.toThrow('nothing was saved');
      page.hide();
      await settle();
      expect(disk.document).toBe(savedWorkspace);
      expect(notice.hidden).toBe(false);
      expect(noticeText.textContent).toContain('was not restored');

      await page.retryWorkspaceSave();
      expect(disk.document).toEqual({ projects: [], sessions: [] });
      expect(notice.hidden).toBe(true);
    });

    test.each([[true, 0], [false, 1]])(
      'does not keep the window from closing (not restored: %s)',
      async (workspaceNotRestored, saves) => {
        const saveWorkspaceNow = vi.fn(async () => true);
        const destroy = vi.fn(async () => undefined);
        const close = compileFunction<(event: object) => Promise<void>>(
          functionSource('handleWindowCloseRequested'), {
            destroyingWindow: false, saveWorkspaceNow,
            closeRequestInFlight: false, fileDecisionInFlight: null, fileNavigationInFlight: false,
            guardDirtyFiles: async () => true, currentWindow: { destroy },
            state: { openFiles: [], workspaceNotRestored },
            setStatus: () => undefined, restoreFileEditorFocus: () => undefined,
          },
        );
        await close({ preventDefault: () => undefined });
        expect(saveWorkspaceNow).toHaveBeenCalledTimes(saves);
        expect(destroy).toHaveBeenCalledTimes(1);
      },
    );
  });

  test('retries an attach only while a reloaded page waits for the old client to go', async () => {
    vi.useFakeTimers();
    try {
      const compile = (invoke: (...args: unknown[]) => Promise<unknown>) => Function(
        'invoke', 'PTY_ATTACH_RETRY_DELAYS_MS',
        `"use strict"; return (${functionSource('attachPtyAfterReload')});`,
      )(invoke, [10, 20]) as (request: unknown, canRetry: () => boolean) => Promise<unknown>;

      const request = { options: { threadId: 'p' } };
      const transient = vi.fn()
        .mockRejectedValueOnce("thread 'p' cleanup in progress")
        .mockRejectedValueOnce("thread 'p' already running")
        .mockResolvedValueOnce({ generation: 3 });
      const settled = compile(transient)(request, () => true);
      await vi.runAllTimersAsync();
      await expect(settled).resolves.toEqual({ generation: 3 });
      expect(transient).toHaveBeenCalledTimes(3);

      let paneOpen = true;
      const closed = vi.fn().mockRejectedValue("thread 'p' already running");
      const cancelled = compile(closed)(request, () => paneOpen).catch((error: unknown) => error);
      await Promise.resolve();
      paneOpen = false;
      await vi.runAllTimersAsync();
      expect(await cancelled).toBe("thread 'p' already running");
      expect(closed).toHaveBeenCalledTimes(1);

      const fatal = vi.fn().mockRejectedValue('tmux is unavailable');
      await expect(compile(fatal)(request, () => true)).rejects.toBe('tmux is unavailable');
      expect(fatal).toHaveBeenCalledTimes(1);

      const stuck = vi.fn().mockRejectedValue("thread 'p' already running");
      const bounded = compile(stuck)(request, () => true).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      await expect(bounded).resolves.toBe("thread 'p' already running");
      expect(stuck).toHaveBeenCalledTimes(3);

      for (const message of ["thread 'other' already running", 'service cleanup in progress']) {
        const unrelated = vi.fn().mockRejectedValue(message);
        const refused = compile(unrelated)(request, () => true).catch((error: unknown) => error);
        await vi.runAllTimersAsync();
        expect(await refused).toBe(message);
        expect(unrelated).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test('a new main document re-arms authority and takes the old attach clients in one step', () => {
    const app = readFileSync(join(tauriRoot, 'src-tauri/src/app.rs'), 'utf8');
    const hook = app.slice(app.indexOf('.on_page_load('), app.indexOf('.invoke_handler('));
    // Only the trusted main webview's own navigations, never a child browser.
    expect(hook).toContain('webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Started)');
    expect(hook).toMatch(/let document = webview[\s\S]*?\.begin_main_document\(\);/);
    // The registry adopts the authority's new document number, and the
    // previous document's clients are taken synchronously; only their
    // termination runs off the event loop.
    const take = hook.indexOf('pty_launch::ATTACH_CLIENTS.lock().begin_document(document)');
    const release = hook.indexOf('pty_launch::release_attach_clients(previous)');
    expect(take).toBeGreaterThan(hook.indexOf('.begin_main_document();'));
    expect(release).toBeGreaterThan(take);
    expect(hook.slice(take, release)).toContain('spawn_blocking');
    expect(hook.slice(0, take)).not.toContain('spawn_blocking');
  });

  test('a page names its own document on every request whose result belongs to it', () => {
    const page = '(state.env || {}).main_document';
    const boot = functionSource('boot');
    const reconciles = boot.split('invoke("native_project_reconcile"').slice(1);
    expect(reconciles).toHaveLength(2);
    for (const call of reconciles) {
      expect(call.slice(0, call.indexOf(');'))).toContain(`document: ${page}`);
    }
    for (const command of ['open', 'location', 'init', 'clone']) {
      const calls = mainSource.split(`invoke("native_project_${command}",`).slice(1);
      expect(calls).toHaveLength(1);
      expect(calls[0].slice(0, calls[0].indexOf('});'))).toContain(`document: ${page}`);
    }
    const attach = functionSource('attachThreadClient');
    const options = attach.slice(attach.indexOf('attachPtyAfterReload({'));
    expect(options.slice(0, options.indexOf('.then('))).toContain(`document: ${page}`);
    // The native side reads the number for the page in a synchronous command.
    const lib = readFileSync(join(tauriRoot, 'src-tauri/src/lib.rs'), 'utf8');
    expect(lib).toMatch(/#\[tauri::command\]\s*fn app_environment\(\)/);
    expect(lib).toContain('main_document: pty_launch::current_main_document(),');
  });

  test('each command checks the document its page named, never one it reads itself', () => {
    const lib = readFileSync(join(tauriRoot, 'src-tauri/src/lib.rs'), 'utf8');
    const launch = readFileSync(join(tauriRoot, 'src-tauri/src/pty_launch.rs'), 'utf8');
    const body = (source: string, start: string) => {
      const from = source.indexOf(start);
      expect(from).toBeGreaterThan(-1);
      const open = source.indexOf('{', source.indexOf(')', from));
      let depth = 0;
      for (let index = open; index < source.length; index += 1) {
        if (source[index] === '{') depth += 1;
        if (source[index] === '}') depth -= 1;
        if (depth === 0) return source.slice(from, index + 1);
      }
      throw new Error(`unterminated ${start}`);
    };
    const reconcile = body(lib, 'async fn native_project_reconcile(');
    expect(reconcile).toMatch(/document: u64,/);
    expect(reconcile).toContain('reconcile_startup_roots_for(&roots, document)');
    expect(reconcile).not.toContain('main_document()');

    const open = body(lib, 'async fn native_project_open(');
    expect(open).toMatch(/document: u64,/);
    expect(open).toContain('if authority.main_document() != document {');
    expect(open).toContain('authorize_native_open_for(&selected, document)');
    expect(open).not.toMatch(/let document = /);

    const attach = body(launch, 'pub(crate) async fn pty_attach(');
    expect(attach).toContain('let document = options.document;');
    expect(attach).toContain('admit_attach_document(document)?;');
    expect(attach).not.toContain('.document()');
    const attachBlocking = body(launch, 'fn pty_attach_blocking(');
    expect(attachBlocking).toMatch(/\.record\(document, &thread_id, result\.generation\)/);
  });

  test('explicit close stops the durable session before removing its descriptor', () => {
    const close = functionSource('closeThread');
    expect(close).toContain('invoke("native_session_stop"');
    expect(close.indexOf('invoke("native_session_stop"')).toBeLessThan(
      close.indexOf('state.threads = state.threads.filter'),
    );
    expect(close).toContain('await saveWorkspaceNow()');
  });

  test('explicit retry recreates and attaches an exited durable session', () => {
    const retry = functionSource('retryThread');
    expect(retry).toContain('createNativeSessionForThread(thread)');
    expect(retry).toContain('attachThreadClientAndResolveRecovery(thread)');
  });

  test('distinguishes a dropped client from a stopped durable session', () => {
    const exit = functionSource('handlePtyExit');
    expect(exit).toContain('invoke("native_session_list")');
    expect(exit).toContain('thread.status = persistentLive ? "failed" : "exited"');
  });

  test('loads workspace before discovery and restores live sessions without recreating them', () => {
    const boot = functionSource('boot');
    expect(boot).toContain('await readSavedWorkspace()');
    expect(boot).toContain('invoke("native_session_list")');
    expect(boot).toContain('restorePersistedSessions');
    const restore = functionSource('restorePersistedSessions');
    expect(restore).toContain('PsycheWorkspace.reconcileSessions');
    expect(restore).toContain('invoke("native_session_capture"');
    expect(restore).toContain('attachThreadClientAndResolveRecovery(thread)');
    expect(restore).not.toContain('native_session_create');
  });

  test('starts a shell from Control-T and leaves Control-A and Control-D to the shell', () => {
    const shortcuts = functionSource('routeGlobalShortcut');
    expect(shortcuts).toMatch(
      /e\.ctrlKey && !e\.metaKey[\s\S]*e\.code === "KeyT"[\s\S]*runNewShellCommand/,
    );
    expect(shortcuts).not.toMatch(/KeyA|=== "d"/);
    expect(shortcuts).toMatch(/var meta = e\.metaKey \|\| e\.ctrlKey/);
  });
  test('lists one way to start a session and one to add a project in the help', () => {
    expect(mainSource).toContain('["New session", "⌘T · ⌃T"]');
    expect(mainSource).toContain('["Add a project", "⌘O"]');
    expect(mainSource).not.toMatch(/\["(?:New agent|Choose an agent)/);
  });
});
