import { describe, expect, it } from 'vitest';
import {
  PsychePanes,
  functionSource,
  compileFunction,
  type FocusReportPolicy,
  type PaneFocusLayout,
} from './fixtures.js';

describe('Tauri physical terminal panes', () => {
  it('guards inactive-project hidden-session reopen behind dirty-file cancellation', async () => {
    const state = { activeProjectId: 'active-project' };
    const project = { id: 'inactive-project', selectedWorktreePath: '/old' };
    let projectSwitches = 0;
    let reopenCalls = 0;
    const activateProjectWorktree = compileFunction<(
      value: typeof project, path: string,
    ) => Promise<boolean>>(functionSource('activateProjectWorktree'), {
      showTerminalView: async () => false,
      state,
      setActiveProject: async () => { projectSwitches += 1; return true; },
      activatePaneLayoutFocus: () => undefined,
      renderPaneWorkspace: () => undefined,
      renderGitSurface: () => false,
      renderPanel: () => undefined,
      currentPanel: () => 'browser',
      loadAgentSkills: () => undefined,
      refreshSidebar: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
    });
    const reopenThreadsForWorkspace = compileFunction<(
      value: typeof project, path: string,
    ) => Promise<number>>(functionSource('reopenThreadsForWorkspace'), {
      activateProjectWorktree,
      reopenThreads: () => { reopenCalls += 1; return 1; },
      state,
      focusThread: async () => true,
    });

    await expect(reopenThreadsForWorkspace(project, '/target')).resolves.toBe(0);
    expect(state.activeProjectId).toBe('active-project');
    expect(project.selectedWorktreePath).toBe('/old');
    expect({ projectSwitches, reopenCalls }).toEqual({ projectSwitches: 0, reopenCalls: 0 });
  });

  it('activates an inactive project worktree before reopening its hidden sessions', async () => {
    const state = { activeProjectId: 'active-project' };
    const project = { id: 'inactive-project', selectedWorktreePath: '/old' };
    const calls: string[] = [];
    const activateProjectWorktree = compileFunction<(
      value: typeof project, path: string,
    ) => Promise<boolean>>(functionSource('activateProjectWorktree'), {
      showTerminalView: async () => { calls.push('terminal'); return true; },
      state,
      setActiveProject: async (id: string) => {
        calls.push(`project:${id}`);
        state.activeProjectId = id;
        return true;
      },
      activatePaneLayoutFocus: () => { calls.push('focus'); },
      renderPaneWorkspace: () => { calls.push('panes'); },
      renderGitSurface: () => { calls.push('panel'); return true; },
      renderPanel: () => { calls.push('panel'); },
      currentPanel: () => 'browser',
      loadAgentSkills: () => { calls.push('skills'); },
      refreshSidebar: () => { calls.push('sidebar'); },
      syncProjectBrowser: () => { calls.push('browser'); },
      saveWorkspaceSoon: () => { calls.push('save'); },
    });
    let reopened = 0;
    const reopenThreadsForWorkspace = compileFunction<(
      value: typeof project, path: string,
    ) => Promise<number>>(functionSource('reopenThreadsForWorkspace'), {
      activateProjectWorktree,
      reopenThreads: (projectId: string, path: string) => {
        expect({ projectId, path }).toEqual({ projectId: project.id, path: '/target' });
        reopened += 1;
        (state as { activeProjectId: string; activeThreadId?: string }).activeThreadId = 'hidden-thread';
        return 2;
      },
      state,
      focusThread: async (id: string) => { calls.push(`focus:${id}`); return true; },
    });

    await expect(reopenThreadsForWorkspace(project, '/target')).resolves.toBe(2);
    expect(state.activeProjectId).toBe(project.id);
    expect(project.selectedWorktreePath).toBe('/target');
    expect(reopened).toBe(1);
    expect(calls).toEqual([
      'terminal', `project:${project.id}`,
      'skills', 'sidebar', 'browser', 'save', 'focus:hidden-thread',
    ]);
  });

  it('renders an active-project worktree switch exactly once at coordinator level', async () => {
    const project = { id: 'project', selectedWorktreePath: '/old', lastActiveThreadId: null as string | null };
    const thread = { id: 'thread-a' };
    const state = { activeProjectId: project.id, activeThreadId: null as string | null };
    let renders = 0;
    let gitRenders = 0;
    let refreshes = 0;
    const renderPaneWorkspace = () => { renders += 1; };
    const activatePaneLayoutFocus = compileFunction<(
      value: typeof project, path: string,
    ) => void>(functionSource('activatePaneLayoutFocus'), {
      paneLayoutFor: () => ({
        root: PsychePanes.createLeaf('leaf-a', thread.id),
        focusedLeafId: 'leaf-a',
      }),
      PsychePanes,
      findThread: () => thread,
      state,
      clearPassiveCovenPaneFocus: () => undefined,
      renderPaneWorkspace,
      refreshStatusController: () => { refreshes += 1; },
    });
    const activateProjectWorktree = compileFunction<(
      value: typeof project, path: string,
    ) => Promise<boolean>>(functionSource('activateProjectWorktree'), {
      guardActiveFileBoundary: async () => true,
      showTerminalView: async () => true,
      state,
      setActiveProject: async () => true,
      activatePaneLayoutFocus,
      renderPaneWorkspace,
      renderGitSurface: () => { gitRenders += 1; return true; },
      renderPanel: () => undefined,
      currentPanel: () => 'browser',
      loadAgentSkills: () => undefined,
      refreshSidebar: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => { refreshes += 1; },
    });

    await expect(activateProjectWorktree(project, '/target')).resolves.toBe(true);
    expect(project.selectedWorktreePath).toBe('/target');
    expect(state.activeThreadId).toBe(thread.id);
    expect(renders).toBe(1);
    expect(gitRenders).toBe(1);
    expect(refreshes).toBe(1);
  });

  it('does not focus a Coven layout leaf during passive worktree selection', async () => {
    const project = { id: 'project', selectedWorktreePath: '/old', lastActiveThreadId: 'shell-a' };
    const thread = { id: 'thread-coven', kind: 'coven-attach' };
    const state = { activeProjectId: project.id, activeThreadId: 'stale-thread' as string | null };
    let renders = 0;
    let refreshes = 0;
    const renderPaneWorkspace = () => { renders += 1; };
    const activatePaneLayoutFocus = compileFunction<(
      value: typeof project, path: string,
    ) => void>(functionSource('activatePaneLayoutFocus'), {
      paneLayoutFor: () => ({
        root: PsychePanes.createLeaf('leaf-a', thread.id),
        focusedLeafId: 'leaf-a',
      }),
      PsychePanes,
      findThread: () => thread,
      state,
      clearPassiveCovenPaneFocus: () => undefined,
      renderPaneWorkspace,
      refreshStatusController: () => { refreshes += 1; },
    });
    const activateProjectWorktree = compileFunction<(
      value: typeof project, path: string,
    ) => Promise<boolean>>(functionSource('activateProjectWorktree'), {
      guardActiveFileBoundary: async () => true,
      showTerminalView: async () => true,
      state,
      setActiveProject: async () => true,
      activatePaneLayoutFocus,
      renderPaneWorkspace,
      renderGitSurface: () => false,
      renderPanel: () => undefined,
      currentPanel: () => 'browser',
      loadAgentSkills: () => undefined,
      refreshSidebar: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => { refreshes += 1; },
    });

    await expect(activateProjectWorktree(project, '/target')).resolves.toBe(true);
    expect(project.selectedWorktreePath).toBe('/target');
    expect(project.lastActiveThreadId).toBe('shell-a');
    expect(state.activeThreadId).toBeNull();
    expect(renders).toBe(1);
    expect(refreshes).toBe(1);
  });


  it('refreshes an inactive-project worktree switch once after nested project activation', async () => {
    const project = {
      id: 'project',
      selectedWorktreePath: '/old',
      lastActiveThreadId: 'thread-a',
    };
    const state = {
      activeProjectId: 'other',
      activeThreadId: null as string | null,
      threads: [{
        id: 'thread-a',
        projectId: project.id,
        worktreePath: '/target',
        hidden: false,
      }],
    };
    const options = { refreshStatus: true };
    const focusCalls: Array<{ id: string; options: Record<string, unknown> | undefined }> = [];
    let paneRenders = 0;
    let gitRenders = 0;
    let refreshes = 0;
    const setActiveProject = compileFunction<(
      id: string,
      callOptions?: Record<string, unknown>,
    ) => Promise<boolean>>(functionSource('setActiveProject'), {
      state,
      guardActiveFileBoundary: async () => true,
      showTerminalView: async () => true,
      findProject: () => project,
      restoreProjectLayout: () => undefined,
      clearPassiveCovenPaneFocus: () => undefined,
      loadAgentSkills: () => undefined,
      activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
      focusThread: async (id: string, focusOptions?: Record<string, unknown>) => {
        focusCalls.push({ id, options: focusOptions });
        state.activeThreadId = id;
        paneRenders += 1;
        return true;
      },
      renderPaneWorkspace: () => { paneRenders += 1; },
      renderGitSurface: () => { gitRenders += 1; return true; },
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => { refreshes += 1; },
    });
    const activateProjectWorktree = compileFunction<(
      value: typeof project,
      path: string,
      callOptions?: Record<string, unknown>,
    ) => Promise<boolean>>(functionSource('activateProjectWorktree'), {
      showTerminalView: async () => true,
      state,
      setActiveProject,
      activatePaneLayoutFocus: () => undefined,
      renderPaneWorkspace: () => { paneRenders += 1; },
      renderGitSurface: () => { gitRenders += 1; return true; },
      renderPanel: () => undefined,
      currentPanel: () => 'browser',
      loadAgentSkills: () => undefined,
      refreshSidebar: () => undefined,
      syncProjectBrowser: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => { refreshes += 1; },
    });

    await expect(activateProjectWorktree(project, '/target', options)).resolves.toBe(true);
    expect(state.activeProjectId).toBe(project.id);
    expect(state.activeThreadId).toBe('thread-a');
    expect(project.selectedWorktreePath).toBe('/target');
    expect(focusCalls).toEqual([
      { id: 'thread-a', options: { refreshStatus: false } },
    ]);
    expect(paneRenders).toBe(1);
    expect(gitRenders).toBe(1);
    expect(refreshes).toBe(1);
    expect(options).toEqual({ refreshStatus: true });
  });

  it('does not restore a visible local Coven pane during passive project activation', async () => {
    const project = {
      id: 'project',
      selectedWorktreePath: '/target',
      lastActiveThreadId: 'thread-chat',
    };
    const state = {
      activeProjectId: 'other',
      activeThreadId: 'stale-thread' as string | null,
      threads: [
        {
          id: 'thread-chat',
          kind: 'coven-code',
          projectId: project.id,
          worktreePath: '/target',
          hidden: false,
        },
        {
          id: 'thread-attach',
          kind: 'coven-attach',
          projectId: project.id,
          worktreePath: '/target',
          hidden: false,
        },
      ],
    };
    const focusCalls: Array<{ id: string; options: Record<string, unknown> | undefined }> = [];
    let renderCalls = 0;
    let sidebarCalls = 0;
    let tabCalls = 0;
    let syncCalls = 0;
    const setActiveProject = compileFunction<(
      id: string,
      callOptions?: Record<string, unknown>,
    ) => Promise<boolean>>(functionSource('setActiveProject'), {
      state,
      guardActiveFileBoundary: async () => true,
      showTerminalView: async () => true,
      findProject: () => project,
      restoreProjectLayout: () => undefined,
      clearPassiveCovenPaneFocus: () => undefined,
      loadAgentSkills: () => undefined,
      activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
      focusThread: async (id: string, focusOptions?: Record<string, unknown>) => {
        focusCalls.push({ id, options: focusOptions });
        state.activeThreadId = id;
        return true;
      },
      renderPaneWorkspace: () => { renderCalls += 1; },
      renderGitSurface: () => false,
      refreshSidebar: () => { sidebarCalls += 1; },
      refreshTabs: () => { tabCalls += 1; },
      syncProjectBrowser: () => { syncCalls += 1; },
      saveWorkspaceSoon: () => undefined,
    });

    await expect(setActiveProject(project.id)).resolves.toBe(true);
    expect(state.activeProjectId).toBe(project.id);
    expect(state.activeThreadId).toBeNull();
    expect(project.lastActiveThreadId).toBeNull();
    expect(focusCalls).toEqual([]);
    expect(renderCalls).toBe(1);
    expect(sidebarCalls).toBe(1);
    expect(tabCalls).toBe(1);
    expect(syncCalls).toBe(2);
  });

  it('restores an eligible scoped pane when the remembered pane is outside the active set', async () => {
    const project = {
      id: 'project-b',
      selectedWorktreePath: '/repo-b',
      lastActiveThreadId: 'thread-excluded',
    };
    const excluded = {
      id: 'thread-excluded',
      projectId: project.id,
      worktreePath: project.selectedWorktreePath,
      hidden: false,
    };
    const member = {
      id: 'thread-member',
      projectId: project.id,
      worktreePath: project.selectedWorktreePath,
      hidden: false,
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-excluded', excluded.id),
        'leaf-excluded',
        PsychePanes.createLeaf('leaf-member', member.id),
        'split-b',
      ),
      focusedLeafId: 'leaf-excluded',
      activeSetId: 'set-b',
    };
    const focusSets = [{ id: 'set-b', threadIds: [member.id] }];
    const findFocusSet = compileFunction<
      (id: string) => { id: string; threadIds: string[] } | null
    >(functionSource('findFocusSet'), { focusSets });
    const scopedPaneRoot = compileFunction<
      (value: PaneFocusLayout) => Record<string, unknown> | null
    >(functionSource('scopedPaneRoot'), { findFocusSet, PsychePanes });
    const paneFocusEligible = compileFunction<
      (value: PaneFocusLayout | null, threadId: string) => boolean
    >(functionSource('paneFocusEligible'), { scopedPaneRoot, PsychePanes });
    const state = {
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a' as string | null,
      threads: [excluded, member],
    };
    const focusCalls: string[] = [];
    const renderedThreadIds: Array<string | null> = [];
    const setActiveProject = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('setActiveProject'), {
        state,
        showTerminalView: async () => true,
        findProject: () => project,
        clearPassiveCovenPaneFocus: () => undefined,
        loadAgentSkills: () => undefined,
        activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
        paneLayoutFor: () => layout,
        scopedPaneRoot,
        paneFocusEligible,
        PsychePanes,
        focusThread: async (id: string) => {
          focusCalls.push(id);
          if (!paneFocusEligible(layout, id)) return false;
          state.activeThreadId = id;
          project.lastActiveThreadId = id;
          renderedThreadIds.push(id);
          return true;
        },
        renderPaneWorkspace: () => { renderedThreadIds.push(state.activeThreadId); },
        renderGitSurface: () => false,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        syncProjectBrowser: () => undefined,
        saveWorkspaceSoon: () => undefined,
      },
    );

    await expect(setActiveProject(project.id)).resolves.toBe(true);
    expect(state.activeProjectId).toBe(project.id);
    expect(state.activeThreadId).toBe(member.id);
    expect(project.lastActiveThreadId).toBe(member.id);
    expect(focusCalls).toEqual([member.id]);
    expect(renderedThreadIds).toEqual([member.id]);
  });

  it('clears the previous project thread when the active set has no eligible live pane', async () => {
    const project = {
      id: 'project-b',
      selectedWorktreePath: '/repo-b',
      lastActiveThreadId: 'thread-excluded',
    };
    const excluded = {
      id: 'thread-excluded',
      projectId: project.id,
      worktreePath: project.selectedWorktreePath,
      hidden: false,
    };
    const hiddenMember = {
      id: 'thread-hidden',
      projectId: project.id,
      worktreePath: project.selectedWorktreePath,
      hidden: true,
    };
    const layout: PaneFocusLayout = {
      root: PsychePanes.insertBelow(
        PsychePanes.createLeaf('leaf-excluded', excluded.id),
        'leaf-excluded',
        PsychePanes.createLeaf('leaf-hidden', hiddenMember.id),
        'split-b',
      ),
      focusedLeafId: 'leaf-excluded',
      activeSetId: 'set-b',
    };
    const focusSets = [{ id: 'set-b', threadIds: [hiddenMember.id] }];
    const findFocusSet = compileFunction<
      (id: string) => { id: string; threadIds: string[] } | null
    >(functionSource('findFocusSet'), { focusSets });
    const scopedPaneRoot = compileFunction<
      (value: PaneFocusLayout) => Record<string, unknown> | null
    >(functionSource('scopedPaneRoot'), { findFocusSet, PsychePanes });
    const paneFocusEligible = compileFunction<
      (value: PaneFocusLayout | null, threadId: string) => boolean
    >(functionSource('paneFocusEligible'), { scopedPaneRoot, PsychePanes });
    const state = {
      activeProjectId: 'project-a',
      activeThreadId: 'thread-a' as string | null,
      threads: [excluded, hiddenMember],
    };
    const focusCalls: string[] = [];
    const renderCalls: Array<{ projectId: string; threadId: string | null }> = [];
    const setActiveProject = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('setActiveProject'), {
        state,
        showTerminalView: async () => true,
        findProject: () => project,
        clearPassiveCovenPaneFocus: () => undefined,
        loadAgentSkills: () => undefined,
        activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
        paneLayoutFor: () => layout,
        scopedPaneRoot,
        paneFocusEligible,
        PsychePanes,
        focusThread: async (id: string) => {
          focusCalls.push(id);
          const thread = state.threads.find((candidate) => candidate.id === id);
          if (!thread || thread.hidden || !paneFocusEligible(layout, id)) return false;
          state.activeThreadId = id;
          return true;
        },
        renderPaneWorkspace: () => {
          renderCalls.push({
            projectId: state.activeProjectId,
            threadId: state.activeThreadId,
          });
        },
        renderGitSurface: () => false,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        syncProjectBrowser: () => undefined,
        saveWorkspaceSoon: () => undefined,
      },
    );

    await expect(setActiveProject(project.id)).resolves.toBe(true);
    expect(state.activeProjectId).toBe(project.id);
    expect(state.activeThreadId).toBeNull();
    expect(focusCalls).toEqual([]);
    expect(renderCalls).toEqual([{ projectId: project.id, threadId: null }]);
  });


  it('refreshes direct focusThread by default and allows batched suppression', async () => {
    const state = { activeProjectId: 'project', activeThreadId: null as string | null };
    const project = {
      id: 'project',
      lastActiveThreadId: null as string | null,
      selectedWorktreePath: null as string | null,
    };
    const thread = {
      id: 'thread-a',
      kind: 'shell',
      projectId: project.id,
      worktreePath: '/repo',
      status: 'running',
      pane: { id: 'pane-a' },
      hidden: false,
      closing: false,
      closeStarted: false,
      term: { blur: () => undefined, focus: () => undefined },
    };
    let refreshes = 0;
    const focusThread = compileFunction<(
      id: string,
      options?: { refreshStatus?: boolean },
    ) => Promise<boolean>>(functionSource('focusThread'), {
      findThread: (id: string) => (id === thread.id ? thread : null),
      isDormantThread: () => false,
      showTerminalView: async () => true,
      focusedTerminalThreadForRender: () => null,
      markActiveSurface: () => undefined,
      state,
      findProject: () => project,
      activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
      paneLayoutFor: () => null,
      PsychePanes,
      renderPaneWorkspace: () => undefined,
      withTerminalFocusReportToken: (
        _thread: unknown,
        _report: string,
        _policy: FocusReportPolicy,
        action: () => unknown,
      ) => action(),
      renderGitSurface: () => false,
      refreshSidebar: () => undefined,
      requestAnimationFrame: (callback: () => void) => callback(),
      scheduleTerminalPaneFits: () => undefined,
      isLiveThread: () => true,
      terminalHost: { contains: () => true },
      syncBrowserBounds: () => undefined,
      setProjectStatus: () => undefined,
      statusLevel: () => 'ok',
      refreshStatusController: () => { refreshes += 1; },
    });

    await expect(focusThread(thread.id)).resolves.toBe(true);
    await expect(focusThread(thread.id, { refreshStatus: false })).resolves.toBe(true);
    expect(state.activeThreadId).toBe(thread.id);
    expect(project.lastActiveThreadId).toBe(thread.id);
    expect(project.selectedWorktreePath).toBe('/repo');
    expect(refreshes).toBe(1);
  });

  it('refreshes the Git owner once when direct focus changes project and worktree scope', async () => {
    const oldProject = {
      id: 'project-a',
      selectedWorktreePath: '/worktree-a',
      lastActiveThreadId: null as string | null,
    };
    const nextProject = {
      id: 'project-b',
      selectedWorktreePath: '/worktree-b-old',
      lastActiveThreadId: null as string | null,
    };
    const state = {
      activeProjectId: oldProject.id,
      activeThreadId: 'thread-a' as string | null,
    };
    const thread = {
      id: 'thread-b',
      kind: 'shell',
      projectId: nextProject.id,
      worktreePath: '/worktree-b',
      status: 'running',
      term: null,
    };
    let generation = 1;
    const renderedScopes: string[] = [];
    const activeProject = () => state.activeProjectId === nextProject.id ? nextProject : oldProject;
    const activeWorkspaceRoot = (project: typeof oldProject) => project.selectedWorktreePath;
    const requestMatches = compileFunction<(
      projectId: string,
      workspaceRoot: string,
      candidate: number,
    ) => boolean>(functionSource('gitPanelRequestMatches'), {
      activeProject,
      activeWorkspaceRoot,
      gitPanelRequestGate: { isCurrent: (candidate: number) => candidate === generation },
      gitPaneIsVisible: () => true,
    });
    const focusThread = compileFunction<(id: string) => Promise<boolean>>(
      functionSource('focusThread'), {
        findThread: (id: string) => id === thread.id ? thread : null,
        showTerminalView: async () => true,
        focusedTerminalThreadForRender: () => null,
        markActiveSurface: () => undefined,
        state,
        findProject: (id: string) => id === nextProject.id ? nextProject : null,
        activeWorkspaceRoot,
        paneLayoutFor: () => null,
        PsychePanes,
        renderPaneWorkspace: () => undefined,
        renderGitSurface: () => {
          generation += 1;
          renderedScopes.push(`${state.activeProjectId}:${nextProject.selectedWorktreePath}`);
          return true;
        },
        refreshSidebar: () => undefined,
        withTerminalFocusReportToken: (
          _thread: unknown,
          _report: string,
          _policy: FocusReportPolicy,
          action: () => unknown,
        ) => action(),
        requestAnimationFrame: (callback: () => void) => callback(),
        scheduleTerminalPaneFits: () => undefined,
        isLiveThread: () => true,
        terminalHost: { hidden: false, contains: () => true },
        syncBrowserBounds: () => undefined,
        setProjectStatus: () => undefined,
        statusLevel: () => 'ok',
        refreshStatusController: () => undefined,
      },
    );

    const oldGeneration = generation;
    await expect(focusThread(thread.id)).resolves.toBe(true);
    expect(renderedScopes).toEqual(['project-b:/worktree-b']);
    expect(requestMatches('project-a', '/worktree-a', oldGeneration)).toBe(false);
    expect(requestMatches('project-b', '/worktree-b', generation)).toBe(true);

    await expect(focusThread(thread.id)).resolves.toBe(true);
    expect(renderedScopes).toEqual(['project-b:/worktree-b']);
  });

  it('refreshes direct setActiveProject once while honoring suppressed outer refresh', async () => {
    const createSetActiveProject = (
      state: {
        activeProjectId: string;
        activeThreadId: string | null;
        threads: Array<Record<string, unknown>>;
      },
      project: {
        id: string;
        selectedWorktreePath: string;
        lastActiveThreadId: string | null;
      },
      focusCalls: Array<{ id: string; options: Record<string, unknown> | undefined }>,
      refreshes: { count: number },
    ) => compileFunction<(
      id: string,
      callOptions?: Record<string, unknown>,
    ) => Promise<boolean>>(functionSource('setActiveProject'), {
      state,
      guardActiveFileBoundary: async () => true,
      showTerminalView: async () => true,
      findProject: () => project,
      restoreProjectLayout: () => undefined,
      clearPassiveCovenPaneFocus: () => undefined,
      loadAgentSkills: () => undefined,
      activeWorkspaceRoot: (value: typeof project) => value.selectedWorktreePath,
      focusThread: async (id: string, focusOptions?: Record<string, unknown>) => {
        focusCalls.push({ id, options: focusOptions });
        state.activeThreadId = id;
        return true;
      },
      renderPaneWorkspace: () => undefined,
      renderGitSurface: () => false,
      refreshSidebar: () => undefined,
      refreshTabs: () => undefined,
      syncProjectBrowser: () => undefined,
      ensureProjectCoven: async () => null,
      setStatus: () => undefined,
      saveWorkspaceSoon: () => undefined,
      refreshStatusController: () => { refreshes.count += 1; },
    });

    const directProject = {
      id: 'project',
      selectedWorktreePath: '/repo',
      lastActiveThreadId: 'thread-a',
    };

    const defaultState = {
      activeProjectId: 'other',
      activeThreadId: null as string | null,
      threads: [{
        id: 'thread-a',
        projectId: directProject.id,
        worktreePath: '/repo',
        hidden: false,
      }],
    };
    const defaultOptions = { ensureCoven: false };
    const defaultFocusCalls: Array<{ id: string; options: Record<string, unknown> | undefined }> = [];
    const defaultRefreshes = { count: 0 };
    const setActiveProject = createSetActiveProject(
      defaultState,
      directProject,
      defaultFocusCalls,
      defaultRefreshes,
    );

    await expect(setActiveProject(directProject.id, defaultOptions)).resolves.toBe(true);
    expect(defaultState.activeProjectId).toBe(directProject.id);
    expect(defaultFocusCalls).toEqual([
      { id: 'thread-a', options: { ensureCoven: false, refreshStatus: false } },
    ]);
    expect(defaultRefreshes.count).toBe(1);
    expect(defaultOptions).toEqual({ ensureCoven: false });

    const suppressedState = {
      activeProjectId: 'other',
      activeThreadId: null as string | null,
      threads: [{
        id: 'thread-a',
        projectId: directProject.id,
        worktreePath: '/repo',
        hidden: false,
      }],
    };
    const suppressedOptions = { refreshStatus: false };
    const suppressedFocusCalls: Array<{ id: string; options: Record<string, unknown> | undefined }> = [];
    const suppressedRefreshes = { count: 0 };
    const suppressedSetActiveProject = createSetActiveProject(
      suppressedState,
      directProject,
      suppressedFocusCalls,
      suppressedRefreshes,
    );

    await expect(
      suppressedSetActiveProject(directProject.id, suppressedOptions),
    ).resolves.toBe(true);
    expect(suppressedFocusCalls).toEqual([
      { id: 'thread-a', options: { refreshStatus: false } },
    ]);
    expect(suppressedRefreshes.count).toBe(0);
    expect(suppressedOptions).toEqual({ refreshStatus: false });
  });
});
