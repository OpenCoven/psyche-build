import { describe, expect, it } from 'vitest';
import {
  stylesCss,
  PsychePanes,
  functionSource,
  compileFunction,
  type FocusReportPolicy,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('projects pane-tree layout ratios into a simultaneous DOM tree', () => {
    expect(functionSource('renderPaneNode')).toMatch(/terminal-pane-split/);
    expect(functionSource('renderPaneNode')).toMatch(/terminal-pane-branch/);
    expect(functionSource('renderPaneNode')).toMatch(/createPaneDivider\(node, ratio\)/);
    expect(functionSource('renderPaneWorkspace')).toMatch(/PsychePanes\.layoutRects/);
    expect(functionSource('renderPaneWorkspace')).toMatch(/split\.ratio/);
    expect(functionSource('renderPaneWorkspace')).toMatch(/scheduleTerminalPaneFits\(\)/);
    expect(stylesCss).not.toMatch(/\.term-instance\.active\s*\{\s*visibility:\s*visible/);
    expect(stylesCss).toMatch(/\.terminal-pane\.focused/);
    expect(stylesCss).toMatch(/\.terminal-pane-body/);
  });

  it('does not render file minimap chrome when a terminal owns canvas focus', () => {
    const calls: string[] = [];
    const activeFile = { id: 'file-a' };
    const terminalHost = {
      children: ['stale-pane'],
      replaceChildren: () => {
        terminalHost.children = [];
        calls.push('clear');
      },
    };
    const renderPaneWorkspace = compileFunction<() => void>(functionSource('renderPaneWorkspace'), {
      terminalHost,
      focusedTerminalThreadForRender: () => null,
      withTerminalFocusReportToken: (
        _thread: unknown,
        _report: string,
        _policy: FocusReportPolicy,
        action: () => unknown,
      ) => action(),
      stageBrowserSurface: () => { calls.push('stage'); },
      stageGitSurface: () => { calls.push('stage-git'); },
      activePaneLayout: () => null,
      renderTerminalEmptyState: () => { calls.push('empty'); },
      renderPaneMinimap: (layout: unknown, file: unknown) => {
        expect(layout).toBeNull();
        expect(file).toBeNull();
        calls.push('minimap');
      },
      filesPaneHasCanvasFocus: () => false,
      findOpenFile: (id: string | null) => {
        expect(id).toBe('file-a');
        return activeFile;
      },
      syncAllPtyVisibility: () => { calls.push('visibility'); },
      state: { activeFileId: 'file-a' },
      restoreRenderedTerminalFocus: () => undefined,
    });

    renderPaneWorkspace();
    expect(terminalHost.children).toEqual([]);
    expect(calls).toEqual(['stage', 'stage-git', 'clear', 'empty', 'minimap', 'visibility']);

  });

  it('renders file tabs without depending on terminal thread visibility', () => {
    expect(functionSource('refreshTabs')).not.toMatch(/activeProjectThreads/);
  });

  it('preserves focus when detaching a background leaf', () => {
    const leafA = PsychePanes.createLeaf('a', 'thread-a');
    const leafB = PsychePanes.createLeaf('b', 'thread-b');
    const leafC = PsychePanes.createLeaf('c', 'thread-c');
    const root = PsychePanes.insertBelow(
      PsychePanes.insertBelow(leafA, 'a', leafB, 'split-1'),
      'a',
      leafC,
      'split-2',
    );
    const key = 'project\0worktree';
    const paneLayouts = new Map([[key, { root, focusedLeafId: 'a' }]]);
    const paneLayoutKey = () => key;
    const detachThreadPane = compileFunction<(thread: {
      id: string; projectId: string; worktreePath: string;
    }) => string | null>(functionSource('detachThreadPane'), {
      paneLayoutKey,
      paneLayouts,
      PsychePanes,
    });

    expect(detachThreadPane({
      id: 'thread-b', projectId: 'project', worktreePath: 'worktree',
    })).toBe('thread-c');
    expect(paneLayouts.get(key)?.focusedLeafId).toBe('a');

    let counter = 0;
    const preparePanePlacement = compileFunction<(
      threadId: string, projectId: string, worktreePath: string,
    ) => { value: { root: typeof root; focusedLeafId: string } } | null>(
      `(() => { ${functionSource('browserDockId')}; ${functionSource('paneAnchor')}; return ${functionSource('preparePanePlacement')}; })()`,
      {
        findThread: () => null,
        paneLayoutKey,
        paneLayouts,
        PsychePanes,
        nextPaneId: (prefix: string) => `${prefix}-${++counter}`,
        measuredTerminalHost: () => ({ x: 0, y: 0, width: 800, height: 500 }),
        PANE_MINIMUMS: { width: 320, height: 120, separator: 6 },
      },
    );
    const placement = preparePanePlacement('thread-d', 'project', 'worktree');
    expect(placement?.value.root).toMatchObject({
      type: 'split',
      first: {
        type: 'split',
        first: { threadId: 'thread-a' },
        second: { threadId: 'thread-d' },
      },
      second: { threadId: 'thread-c' },
    });
  });

  it('does not deduplicate a hidden Coven thread when ensuring a workspace', async () => {
    const project = { id: 'project', worktrees: [{ path: '/repo' }] };
    const thread = {
      id: 'thread-a', projectId: project.id, worktreePath: '/repo',
      kind: 'coven-code', status: 'running', hidden: true, pane: { id: 'pane-a' },
    };
    const state = { threads: [thread] };
    let focused = 0;
    let spawned = 0;
    const replacement = { ...thread, id: 'thread-b', hidden: false };
    const ensureProjectCoven = compileFunction<(value: typeof project) => Promise<typeof replacement>>(
      functionSource('ensureProjectCoven'),
      {
        selectedWorktree: () => project.worktrees[0],
        state,
        focusThread: async () => { focused += 1; },
        spawnCovenThread: async () => { spawned += 1; return replacement; },
        covenEnsureFlights: new Map(),
      },
    );

    await expect(ensureProjectCoven(project)).resolves.toBe(replacement);
    expect(thread.hidden).toBe(true);
    expect({ focused, spawned }).toEqual({ focused: 0, spawned: 1 });
  });

  it('keeps mounted pane metadata current for status and rename changes', () => {
    const attributes = new Map<string, string>();
    const paneAttributes = new Map<string, string>();
    const branch = {
      classList: { contains: (name: string) => name === 'terminal-pane-branch' },
      dataset: {} as Record<string, string>,
      firstElementChild: null as null | {
        classList: { contains: (name: string) => boolean };
        dataset: Record<string, string>;
      },
    };
    const paneClasses = new Set(['terminal-pane']);
    const thread = {
      id: 'thread-a', projectId: 'project', name: 'Psyche', status: 'starting',
      pane: {
        dataset: {} as Record<string, string>,
        classList: { contains: (name: string) => paneClasses.has(name) },
        parentElement: branch,
        setAttribute: (name: string, value: string) => paneAttributes.set(name, value),
        removeAttribute: (name: string) => { paneAttributes.delete(name); },
      },
      paneTitle: { textContent: '' },
      paneClose: { setAttribute: (name: string, value: string) => attributes.set(name, value) },
    };
    branch.firstElementChild = thread.pane;
    const applyPaneStatus = compileFunction<(element: unknown, status: string) => string>(
      functionSource('applyPaneStatus'),
      {},
    );
    const syncPaneBranchStatusChrome = compileFunction<(element: unknown) => void>(
      functionSource('syncPaneBranchStatusChrome'),
      {},
    );
    const syncThreadPaneMetadata = compileFunction<(value: typeof thread) => void>(
      functionSource('syncThreadPaneMetadata'),
      {
        applyPaneStatus,
        syncPaneBranchStatusChrome,
        PsycheSessions: { agentMark: (id?: string) => id ? { id, label: 'Claude' } : null },
        threadLaneLabel: () => 'main',
        // No pane tree in this harness: the span/maximise controls have nothing
        // to reflect, which is exactly the detached-pane case.
        paneLayoutForThread: () => null,
        PsychePanes: { findLeafByThreadId: () => null },
        syncPaneSpanControl: () => undefined,
        syncPaneMaxControl: () => undefined,
        sessionCloseLabel: (value: typeof thread) => `Stop and close ${value.name}`,
      },
    );
    syncThreadPaneMetadata(thread);
    expect(thread.pane.dataset.status).toBe('starting');
    expect(paneAttributes.get('aria-label')).toBe('Psyche, status starting');
    expect(paneAttributes.get('aria-description')).toBe('Status: starting');
    expect(branch.dataset.status).toBe('starting');

    thread.status = 'running';
    syncThreadPaneMetadata(thread);
    expect(thread.pane.dataset.status).toBe('running');
    expect(paneAttributes.get('aria-label')).toBe('Psyche, status running');
    expect(paneAttributes.get('aria-description')).toBe('Status: running');
    expect('status' in branch.dataset).toBe(false);

    thread.status = 'failed';
    syncThreadPaneMetadata(thread);
    expect(thread.pane.dataset.status).toBe('failed');
    expect(paneAttributes.get('aria-label')).toBe('Psyche, status failed');
    expect(paneAttributes.get('aria-description')).toBe('Status: failed');
    expect(branch.dataset.status).toBe('failed');

    thread.status = 'exited';
    syncThreadPaneMetadata(thread);
    expect(thread.pane.dataset.status).toBe('exited');
    expect(paneAttributes.get('aria-label')).toBe('Psyche, status exited');
    expect(paneAttributes.get('aria-description')).toBe('Status: exited');
    expect(branch.dataset.status).toBe('exited');

    thread.status = 'paused';
    syncThreadPaneMetadata(thread);
    expect('status' in thread.pane.dataset).toBe(false);
    expect(paneAttributes.get('aria-label')).toBe('Psyche');
    expect(paneAttributes.has('aria-description')).toBe(false);
    expect('status' in branch.dataset).toBe(false);

    thread.status = '';
    syncThreadPaneMetadata(thread);
    expect('status' in thread.pane.dataset).toBe(false);
    expect(paneAttributes.get('aria-label')).toBe('Psyche');
    expect(paneAttributes.has('aria-description')).toBe(false);

    const renameThread = compileFunction<(id: string, name: string) => boolean>(
      functionSource('renameThread'),
      {
        findThread: () => thread,
        syncThreadPaneMetadata,
        saveWorkspaceSoon: () => undefined,
        state: { activeThreadId: null },
        setProjectStatus: () => undefined,
        findProject: () => ({ id: 'project' }),
        statusLevel: () => 'ok',
      },
    );
    thread.status = 'running';
    expect(renameThread(thread.id, 'Renamed')).toBe(true);
    expect(thread.paneTitle.textContent).toBe('Renamed');
    expect(paneAttributes.get('aria-label')).toBe('Renamed, status running');
    expect(paneAttributes.get('aria-description')).toBe('Status: running');
    expect(attributes.get('aria-label')).toBe('Stop and close Renamed');

    expect(functionSource('spawnPty')).toMatch(/thread\.status = "running";[\s\S]*syncThreadPaneMetadata\(thread\)/);
    expect(functionSource('handlePtyExit')).toMatch(/thread\.status = persistentLive \? "failed" : "exited";[\s\S]*syncThreadPaneMetadata\(thread\)/);
    expect(functionSource('spawnPty')).toMatch(/already running[\s\S]*thread\.ptyStarted = true/);
  });
});
