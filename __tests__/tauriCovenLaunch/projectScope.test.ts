import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDeferred as deferred } from '../utils/deferred.js';
import {
  libRs,
  mainJs,
  defaultCapability,
  tauriBuildRs,
  restoreAuthorityPermission,
  covenSessionsRs,
  functionSource,
  rustFunctionSource,
  compileFunction,
  flushPromises,
  gitProject,
  openPickedFolderSource,
} from './fixtures.js';

describe('Tauri Coven launch project scope', () => {
  it('owns durable sessions and attaches disposable PTYs to them', () => {
    expect(libRs).toMatch(/mod native_sessions;/);
    expect(libRs).toMatch(/native_session_create/);
    expect(libRs).toMatch(/native_session_list/);
    expect(libRs).toMatch(/native_session_stop/);
    expect(libRs).toMatch(/native_session_capture/);
    expect(libRs).toMatch(/struct PtyAttachOptions/);
    expect(libRs).toMatch(/fn pty_attach\s*\(/);
    expect(libRs).toMatch(/build_attach_args/);
    expect(libRs).toMatch(/tauri::generate_handler!\s*\[[\s\S]*pty_attach\s*,/);
  });

  it('registers the canonical project path command and requires validated PTY roots', () => {
    expect(libRs).toMatch(/fn canonical_project_path\s*\(\s*root\s*:\s*String\s*\)/);
    expect(libRs).toMatch(/tauri::generate_handler!\s*\[[\s\S]*canonical_project_path\s*,/);
    expect(libRs).toMatch(/async fn native_project_open\s*\(/);
    expect(libRs).toMatch(/tauri::generate_handler!\s*\[[\s\S]*native_project_open\s*,/);
    expect(libRs).toMatch(/async fn native_project_reconcile\s*\(/);
    expect(libRs).toMatch(/tauri::generate_handler!\s*\[[\s\S]*native_project_reconcile\s*,/);
    expect(libRs).not.toMatch(/fn native_project_restore_authority\s*\(/);
    expect(libRs).not.toContain('native_project_restore_authority,');
    expect(tauriBuildRs).not.toContain('"native_project_restore_authority"');
    expect(defaultCapability.permissions).not.toContain(
      'allow-native-project-restore-authority',
    );
    expect(existsSync(restoreAuthorityPermission)).toBe(false);
    expect(libRs).toMatch(/fn native_project_close\s*\(/);
    expect(libRs).toMatch(/tauri::generate_handler!\s*\[[\s\S]*native_project_close\s*,/);
    expect(libRs).toMatch(/pub cwd:\s*Option<String>/);
    expect(libRs).toMatch(/pub launch_kind:\s*Option<String>/);
    expect(libRs).toMatch(/pub coven_session_id:\s*Option<String>/);
    expect(libRs).toMatch(/pub coven_path:\s*Option<String>/);
    expect(libRs).toMatch(/fn validate_coven_launch_with\s*\(/);
    expect(libRs).toMatch(/fn validate_coven_launch\s*\(/);

    const ptyStart = libRs.slice(
      libRs.indexOf('fn pty_start'),
      libRs.indexOf('#[tauri::command]', libRs.indexOf('fn pty_start') + 1),
    );
    expect(ptyStart).toContain('prepare_pty_start(&options)');
    expect(ptyStart).toContain('validate_coven_launch(&options)');
    expect(ptyStart.indexOf('prepare_pty_start(&options)')).toBeLessThan(
      ptyStart.indexOf('validate_coven_launch(&options)'),
    );
    expect(ptyStart.indexOf('validate_coven_launch(&options)')).toBeLessThan(
      ptyStart.indexOf('.openpty('),
    );
    expect(ptyStart).toContain('resolved_cwd.configure_command_cwd(&mut cmd)');
    const prepareStart = libRs.slice(
      libRs.indexOf('fn prepare_pty_start'),
      libRs.indexOf('#[tauri::command]', libRs.indexOf('fn prepare_pty_start')),
    );
    expect(prepareStart.indexOf('PendingPtyStart::reserve')).toBeLessThan(
      prepareStart.indexOf('projectRoot is required'),
    );
  });

  it('requires the actual trusted webview before Coven launch authority is read', () => {
    const launchCommand = rustFunctionSource(covenSessionsRs, 'coven_launch_session');
    const launchSignatures = covenSessionsRs
      .split('pub(crate) async fn coven_launch_session')
      .slice(1)
      .map(source => source.slice(0, source.indexOf('{')));
    expect(launchSignatures).toHaveLength(2);
    launchSignatures.forEach(signature => {
      expect(signature).toMatch(/webview:\s*tauri::Webview/);
    });
    expect(launchCommand).toMatch(/webview:\s*tauri::Webview/);
    expect(launchCommand).toContain('ensure_trusted_project_caller(webview.label())?');
    expect(
      launchCommand.indexOf('ensure_trusted_project_caller(webview.label())?'),
    ).toBeLessThan(launchCommand.indexOf('authority.open_project_roots()'));

    const closeCommand = rustFunctionSource(libRs, 'native_project_close');
    expect(closeCommand).toMatch(/webview:\s*tauri::Webview/);
    expect(closeCommand).toContain('ensure_trusted_project_caller(webview.label())?');
    expect(
      closeCommand.indexOf('ensure_trusted_project_caller(webview.label())?'),
    ).toBeLessThan(closeCommand.indexOf('authority.revoke_native_open'));

    expect(libRs).toContain('NativeProjectAuthority::from_startup()');
    expect(libRs).toContain('native_workspace::workspace_default_path()');
    expect(libRs).toContain('native_workspace::load_workspace_from');
  });

  it('does not expose startup authority restoration to webview JavaScript', () => {
    expect(mainJs).not.toContain('native_project_restore_authority');
    expect(mainJs).not.toContain('authorizeRestoredProject');
  });

  it('refuses to reopen a project while native authority cleanup is quarantined', async () => {
    const state = { projects: [] as Array<Record<string, unknown>> };
    const statuses: string[] = [];
    const addProject = compileFunction<
      (root: string) => Promise<Record<string, unknown> | null>
    >(functionSource('addProject'), {
      canonicalProjectPath: async (root: string) => root,
      pendingNativeProjectRevocations: new Map([
        ['/repo/project', { root: '/repo/project' }],
      ]),
      setStatus: (message: string) => { statuses.push(message); },
      state,
    });

    await expect(addProject('/repo/project')).resolves.toBeNull();
    expect(state.projects).toEqual([]);
    expect(statuses).toEqual([
      'project authority cleanup is still pending for /repo/project; retry after background cleanup completes',
    ]);
  });

  it('restores native project authority before restart session discovery or creation', () => {
    const restoreProjects = functionSource('restoreSavedProjects');
    expect(restoreProjects).not.toContain('authorizeRestoredProject');
    expect(functionSource('sanitizeSavedProject')).toContain(
      'nativeAuthorityReady: false',
    );

    const boot = functionSource('boot');
    expect(boot.indexOf('await restoreSavedProjects(')).toBeLessThan(
      boot.indexOf('invoke("native_project_reconcile"'),
    );
    expect(boot.indexOf('invoke("native_project_reconcile"')).toBeLessThan(
      boot.indexOf('invoke("native_session_list")'),
    );
    expect(boot).not.toContain('authorizeRestoredProject');

    const picker = functionSource('admitProject');
    expect(picker).toContain('nativeAuthorityReady: true');
    expect(picker).toContain('addProject(selected, admission)');
  });

  it('canonicalizes before project deduplication and reports unavailable paths', () => {
    const canonical = functionSource('canonicalProjectPath');
    expect(canonical).toContain('invoke("canonical_project_path"');
    expect(canonical).toContain('Project path is unavailable: ');
    expect(canonical).toContain('return null');

    const addProject = functionSource('addProject');
    const canonicalize = addProject.indexOf('await canonicalProjectPath(rootPath)');
    const deduplicate = addProject.indexOf('state.projects.find');
    expect(canonicalize).toBeGreaterThanOrEqual(0);
    expect(deduplicate).toBeGreaterThan(canonicalize);
  });

  it('keeps the exact root already authorized by the native picker', async () => {
    const state = {
      projects: [] as Array<Record<string, unknown>>,
      activeProjectId: null as string | null,
      activeThreadId: null as string | null,
    };
    let canonicalizeCalls = 0;
    const addProject = compileFunction<(
      root: string,
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('addProject'),
      {
        canonicalProjectPath: async () => {
          canonicalizeCalls += 1;
          return '/replaced/root';
        },
        state,
        settings: { maxProjects: 8 },
        HARD_MAX_PROJECTS: 8,
        showTerminalView: async () => true,
        makeProjectId: () => 'project-1',
        assignActiveProjectId: (id: string) => { state.activeProjectId = id; },
        renderPaneWorkspace: () => undefined,
        refreshSidebar: () => undefined,
        refreshProjectWorktrees: async () => undefined,
        syncProjectBrowser: () => undefined,
        saveWorkspaceSoon: () => undefined,
        startCovenPolling: () => undefined,
        installAgentControlUi: () => undefined,
        setStatus: () => undefined,
      },
    );

    await expect(addProject('/native/authorized', {
      nativeAuthorityReady: true,
      blockedByClosing: false,
    })).resolves.toMatchObject({
      root: '/native/authorized',
      nativeAuthorityReady: true,
    });
    expect(canonicalizeCalls).toBe(0);
  });

  it('blocks project admission when the canonical root starts closing during reveal', async () => {
    const reveal = deferred<boolean>();
    const revealStarted = deferred<void>();
    const closingNativeProjectRoots = new Set<string>();
    const state = {
      projects: [] as Array<Record<string, unknown>>,
    };
    const operation = { blockedByClosing: false };
    const statuses: Array<[string, string]> = [];
    const addProject = compileFunction<(
      root: string,
      operation: { blockedByClosing: boolean },
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('addProject'),
      {
        canonicalProjectPath: async (root: string) => root,
        closingNativeProjectRoots,
        pendingNativeProjectRevocations: new Map(),
        state,
        settings: { maxProjects: 8 },
        HARD_MAX_PROJECTS: 8,
        setActiveProject: async () => true,
        showTerminalView: async () => {
          revealStarted.resolve();
          return reveal.promise;
        },
        setStatus: (message: string, level: string) => {
          statuses.push([message, level]);
        },
      },
    );

    const admission = addProject('/repo', operation);
    await revealStarted.promise;
    closingNativeProjectRoots.add('/repo');
    reveal.resolve(true);

    await expect(admission).resolves.toBeNull();
    expect(operation.blockedByClosing).toBe(true);
    expect(state.projects).toEqual([]);
    expect(statuses.at(-1)).toEqual([
      'project is still closing for /repo; retry after native authority revocation completes',
      'error',
    ]);
  });

  it('deduplicates concurrent picker opens after reveal without revoking authority', async () => {
    const reveal = deferred<boolean>();
    const state = {
      env: { home: '/home' },
      projects: [] as Array<Record<string, any>>,
      activeProjectId: null as string | null,
      activeThreadId: null as string | null,
    };
    const invocations: string[] = [];
    let nextId = 0;
    let pickerOpens = 0;
    const addProject = compileFunction<(
      root: string,
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('addProject'),
      {
        canonicalProjectPath: async () => {
          throw new Error('native picker roots must not be canonicalized again');
        },
        state,
        settings: { maxProjects: 8 },
        HARD_MAX_PROJECTS: 8,
        showTerminalView: () => reveal.promise,
        makeProjectId: () => `project-${nextId += 1}`,
        assignActiveProjectId: (id: string) => { state.activeProjectId = id; },
        setActiveProject: async (id: string) => {
          state.activeProjectId = id;
          return true;
        },
        renderPaneWorkspace: () => undefined,
        refreshSidebar: () => undefined,
        refreshProjectWorktrees: async () => undefined,
        syncProjectBrowser: () => undefined,
        saveWorkspaceSoon: () => undefined,
        startCovenPolling: () => undefined,
        installAgentControlUi: () => undefined,
        setStatus: () => undefined,
      },
    );
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        invoke: async (command: string) => {
          invocations.push(command);
          if (command === 'native_project_open') {
            pickerOpens += 1;
            return gitProject('/repo');
          }
          return true;
        },
        addProject,
        writeToActive: () => undefined,
      },
    );

    const first = openPickedFolder();
    const second = openPickedFolder();
    await flushPromises();
    reveal.resolve(true);
    await Promise.all([first, second]);

    expect(state.projects).toHaveLength(1);
    expect(state.projects[0]).toMatchObject({
      id: 'project-1',
      root: '/repo',
      nativeAuthorityReady: true,
    });
    expect(invocations).toEqual(['native_project_open', 'native_project_open']);
  });

  it('canonicalizes saved roots concurrently before restoring projects', () => {
    const boot = functionSource('boot');
    expect(boot).toContain('restoreSavedProjects');

    const canonicalize = boot.indexOf('restoreSavedProjects');
    const discover = boot.indexOf('refreshProjectWorktrees');
    expect(canonicalize).toBeGreaterThanOrEqual(0);
    expect(discover).toBeGreaterThan(canonicalize);
  });

  it('ignores retired layout state while sanitizing saved projects', () => {
    const sanitizeSavedProject = compileFunction<
      (saved: Record<string, unknown>) => Record<string, unknown>
    >(functionSource('sanitizeSavedProject'), {
      PsycheSessions: { sanitizeSessionOrder: () => [] },
    });
    const project = sanitizeSavedProject({
      id: 'saved',
      root: '/repo',
      layout: { mode: 'split', panel: 'git', splitFrac: 0.62 },
    });
    expect(project).not.toHaveProperty('layout');
  });

  it('passively restores a saved workspace without launching Coven', async () => {
    const saved = {
      activeProjectId: 'restored-a',
      projects: [
        { id: 'saved-a', root: '/saved/a' },
        { id: 'saved-b', root: '/saved/b' },
      ],
    };
    const restoredProjects = [
      {
        id: 'restored-a',
        root: '/repo/a',
        nativeAuthorityReady: true,
        selectedWorktreePath: '/repo/a/worktrees/feature-a',
        worktrees: [
          { path: '/repo/a', collapsed: false },
          { path: '/repo/a/worktrees/feature-a', collapsed: true },
        ],
        browsersByWorktree: {},
      },
      {
        id: 'restored-b',
        root: '/repo/b',
        nativeAuthorityReady: true,
        selectedWorktreePath: '/repo/b',
        worktrees: [{ path: '/repo/b', collapsed: false }],
        browsersByWorktree: {},
      },
    ];
    const calls: string[] = [];
    const refreshes = new Map(
      restoredProjects.map((project) => [project.id, deferred<void>()]),
    );
    const state = {
      env: {},
      projects: [] as Array<Record<string, any>>,
      activeProjectId: null as string | null,
    };
    const invoke = async (command: string, args?: Record<string, unknown>) => {
      if (command === 'native_project_reconcile') {
        calls.push(`native_project_reconcile:${(args?.roots as string[]).join(',')}`);
        return true;
      }
      if (command === 'native_session_list') return [];
      throw new Error(`unexpected command ${command}`);
    };
    let addProjectRoot: string | null = null;
    let ensureProjectCovenCalls = 0;
    const boot = compileFunction<(env: Record<string, string>) => Promise<void>>(
      functionSource('boot'),
      {
        state,
        installTerminalImageDrop: async () => { calls.push('installTerminalImageDrop'); },
        statusController: null,
        loadSavedWorkspace: async () => saved,
        settings: { maxProjects: 5 },
        HARD_MAX_PROJECTS: 10,
        isRestoringWorkspace: false,
        setWorkspaceNotRestored: () => undefined,
        restoreSavedProjects: async (
          projects: Array<Record<string, unknown>>,
          activeProjectId: string,
          limit: number,
        ) => {
          calls.push(`restoreSavedProjects:${projects.length}:${activeProjectId}:${limit}`);
          return { projects: restoredProjects, activeProjectId: 'restored-a' };
        },
        invoke,
        activeProject: () => {
          calls.push('activeProject');
          return state.projects.find((project) => project.id === state.activeProjectId) || null;
        },
        refreshProjectWorktrees: (project: { id: string }) => {
          calls.push(`refreshProjectWorktrees:${project.id}`);
          const refresh = refreshes.get(project.id);
          if (!refresh) throw new Error(`missing refresh for ${project.id}`);
          return refresh.promise;
        },
        addProject: async (root: string) => {
          addProjectRoot = root;
          calls.push(`addProject:${root}`);
          return null;
        },
        currentBrowserTab: (project: { id: string } | null) => {
          calls.push(`currentBrowserTab:${project ? project.id : 'null'}`);
          return null;
        },
        navigateBrowser: () => { throw new Error('navigateBrowser should not run'); },
        refreshSidebar: () => { calls.push('refreshSidebar'); },
        refreshTabs: () => { calls.push('refreshTabs'); },
        renderBrowserTabs: () => { calls.push('renderBrowserTabs'); },
        syncProjectBrowser: () => { calls.push('syncProjectBrowser'); },
        loadAgentSkills: () => { calls.push('loadAgentSkills'); },
        saveWorkspaceNow: async () => { calls.push('saveWorkspaceNow'); },
        startCovenPolling: () => { calls.push('startCovenPolling'); },
        installAgentControlUi: () => undefined,
        paneMetricsPollTimer: 0,
        clearInterval: () => { calls.push('clearInterval'); },
        setInterval: (_callback: () => void, ms: number) => {
          calls.push(`setInterval:${ms}`);
          return 1;
        },
        refreshVisiblePaneMetrics: () => { calls.push('refreshVisiblePaneMetrics'); },
        refreshStatusController: null,
        openAddProjectWhenEmpty: compileFunction<() => boolean>(functionSource('openAddProjectWhenEmpty'), {
          state, openAddProject: () => { calls.push('openAddProject'); },
        }),
        flushDeferredStatusMessages: () => undefined,
        ensureProjectCoven: async () => {
          ensureProjectCovenCalls += 1;
          throw new Error('ensureProjectCoven must not run');
        },
      },
    );

    let bootSettled = false;
    const bootPromise = boot({ repo_root: '/boot/root', home: '/home/tester' })
      .finally(() => { bootSettled = true; });
    await flushPromises(3);

    expect(ensureProjectCovenCalls).toBe(0);
    expect(addProjectRoot).toBeNull();
    expect(state.env).toEqual({ repo_root: '/boot/root', home: '/home/tester' });
    expect(state.projects).toEqual(restoredProjects);
    expect(state.activeProjectId).toBe('restored-a');
    expect(calls).toEqual([
      'installTerminalImageDrop',
      'restoreSavedProjects:2:restored-a:5',
      'native_project_reconcile:/repo/a,/repo/b',
      'activeProject',
      'refreshProjectWorktrees:restored-a',
      'refreshProjectWorktrees:restored-b',
    ]);
    expect(bootSettled).toBe(false);
    expect(calls).not.toContain('currentBrowserTab:restored-a');
    expect(calls).not.toContain('refreshSidebar');
    expect(calls).not.toContain('refreshTabs');
    expect(calls).not.toContain('renderBrowserTabs');
    expect(calls).not.toContain('syncProjectBrowser');
    expect(calls).not.toContain('loadAgentSkills');
    expect(calls).not.toContain('saveWorkspaceNow');
    expect(calls).not.toContain('startCovenPolling');

    refreshes.get('restored-a')!.resolve();
    await flushPromises();

    expect(calls).toEqual([
      'installTerminalImageDrop',
      'restoreSavedProjects:2:restored-a:5',
      'native_project_reconcile:/repo/a,/repo/b',
      'activeProject',
      'refreshProjectWorktrees:restored-a',
      'refreshProjectWorktrees:restored-b',
    ]);
    expect(bootSettled).toBe(false);
    expect(calls).not.toContain('currentBrowserTab:restored-a');
    expect(calls).not.toContain('refreshSidebar');
    expect(calls).not.toContain('refreshTabs');
    expect(calls).not.toContain('renderBrowserTabs');
    expect(calls).not.toContain('syncProjectBrowser');
    expect(calls).not.toContain('loadAgentSkills');
    expect(calls).not.toContain('saveWorkspaceNow');
    expect(calls).not.toContain('startCovenPolling');

    refreshes.get('restored-b')!.resolve();
    await bootPromise;

    expect(calls).toEqual([
      'installTerminalImageDrop',
      'restoreSavedProjects:2:restored-a:5',
      'native_project_reconcile:/repo/a,/repo/b',
      'activeProject',
      'refreshProjectWorktrees:restored-a',
      'refreshProjectWorktrees:restored-b',
      'currentBrowserTab:restored-a',
      'refreshSidebar',
      'refreshTabs',
      'renderBrowserTabs',
      'syncProjectBrowser',
      'loadAgentSkills',
      'saveWorkspaceNow',
      'startCovenPolling',
      'setInterval:15000',
      'refreshVisiblePaneMetrics',
    ]);
    expect(bootSettled).toBe(true);
    expect(calls.indexOf('startCovenPolling')).toBeGreaterThan(
      calls.indexOf('refreshProjectWorktrees:restored-b'),
    );
  });

  it.each([true, false])('boots with no project and preserves picker consent when the initial workspace save succeeds=%s', async (writable) => {
    const calls: string[] = [];
    const state = {
      env: {},
      projects: [] as Array<Record<string, any>>,
      activeProjectId: null as string | null,
    };
    const invoke = async (command: string, args?: Record<string, unknown>) => {
      if (command === 'native_project_reconcile') {
        calls.push(`native_project_reconcile:${(args?.roots as string[]).join(',')}`);
        return true;
      }
      if (command === 'native_session_list') return [];
      throw new Error(`unexpected command ${command}`);
    };
    let ensureProjectCovenCalls = 0;
    const boot = compileFunction<(env: Record<string, string>) => Promise<void>>(
      functionSource('boot'),
      {
        state,
        installTerminalImageDrop: async () => { calls.push('installTerminalImageDrop'); },
        statusController: null,
        loadSavedWorkspace: async () => null,
        settings: { maxProjects: 5 },
        HARD_MAX_PROJECTS: 10,
        isRestoringWorkspace: false,
        setWorkspaceNotRestored: () => undefined,
        restoreSavedProjects: async () => {
          throw new Error('restoreSavedProjects should not run without saved projects');
        },
        invoke,
        activeProject: () => {
          throw new Error('activeProject should not run without saved projects');
        },
        refreshProjectWorktrees: async () => {
          throw new Error('refreshProjectWorktrees should be owned by addProject');
        },
        addProject: async () => {
          throw new Error('fresh boot must require native_project_open picker consent');
        },
        currentBrowserTab: () => {
          throw new Error('fresh boot must not expose a launchable project');
        },
        navigateBrowser: () => { throw new Error('navigateBrowser should not run'); },
        refreshSidebar: () => { calls.push('refreshSidebar'); },
        refreshTabs: () => { calls.push('refreshTabs'); },
        renderBrowserTabs: () => { calls.push('renderBrowserTabs'); },
        syncProjectBrowser: () => { calls.push('syncProjectBrowser'); },
        loadAgentSkills: () => { calls.push('loadAgentSkills'); },
        saveWorkspaceNow: async () => {
          calls.push('saveWorkspaceNow');
          if (!writable) throw new Error('write denied');
        },
        startCovenPolling: () => { calls.push('startCovenPolling'); },
        installAgentControlUi: () => undefined,
        paneMetricsPollTimer: 0,
        clearInterval: () => { calls.push('clearInterval'); },
        setInterval: (_callback: () => void, ms: number) => {
          calls.push(`setInterval:${ms}`);
          return 1;
        },
        refreshVisiblePaneMetrics: () => { calls.push('refreshVisiblePaneMetrics'); },
        refreshStatusController: null,
        openAddProjectWhenEmpty: compileFunction<() => boolean>(functionSource('openAddProjectWhenEmpty'), {
          state, openAddProject: () => { calls.push('openAddProject'); },
        }),
        flushDeferredStatusMessages: () => undefined,
        ensureProjectCoven: async () => {
          ensureProjectCovenCalls += 1;
          throw new Error('ensureProjectCoven must not run');
        },
      },
    );

    await boot({ repo_root: '/repo/root', home: '/home/tester' });

    expect(ensureProjectCovenCalls).toBe(0);
    expect(state.env).toEqual({ repo_root: '/repo/root', home: '/home/tester' });
    expect(state.projects).toEqual([]);
    expect(state.activeProjectId).toBeNull();
    expect(calls).toEqual([
      'installTerminalImageDrop',
      'native_project_reconcile:',
      'refreshSidebar',
      'refreshTabs',
      'renderBrowserTabs',
      'syncProjectBrowser',
      'loadAgentSkills',
      'saveWorkspaceNow',
      'startCovenPolling',
      'setInterval:15000',
      'refreshVisiblePaneMetrics',
      'openAddProject',
    ]);
    expect(functionSource('boot')).not.toContain('addProject(bootRoot)');
  });

  it('quarantines legacy projects until the native picker reopens one', async () => {
    const legacy = JSON.stringify({
      version: 2,
      activeProjectId: 'legacy-project',
      projects: [{ id: 'legacy-project', root: '/legacy/repo' }],
    });
    const storage = new Map([['legacy-workspace', legacy]]);
    const statuses: Array<[string, string]> = [];
    const commands: string[] = [];
    let addProjectOffers = 0;
    const legacyWorkspaceMigration = { projectsPreserved: false };
    const state = {
      env: {},
      projects: [] as Array<Record<string, any>>,
      threads: [] as Array<Record<string, any>>,
      activeProjectId: null as string | null,
      activeThreadId: null as string | null,
    };
    const invoke = async (command: string) => {
      commands.push(command);
      if (command === 'workspace_load') return null;
      if (command === 'native_project_reconcile') return true;
      if (command === 'native_project_open') return gitProject('/legacy/repo');
      if (command === 'native_session_list' || command === 'native_session_create') {
        throw new Error(`legacy boot must not call ${command}`);
      }
      return true;
    };
    const readSavedWorkspace = compileFunction<() => Promise<null>>(
      functionSource('readSavedWorkspace'),
      {
        workspaceModel: () => ({
          importWorkspaceV2: () => {
            throw new Error('legacy projects must not be imported');
          },
        }),
        invoke,
        localStorage: {
          getItem: (key: string) => storage.get(key) || null,
        },
        LEGACY_WORKSPACE_STATE_KEY: 'legacy-workspace',
        state,
        legacyWorkspaceMigration,
        setStatus: (message: string, level: string) => statuses.push([message, level]),
      },
    );
    const boot = compileFunction<(env: Record<string, string>) => Promise<void>>(
      functionSource('boot'),
      {
        state,
        installTerminalImageDrop: async () => undefined,
        statusController: null,
        readSavedWorkspace,
        legacyWorkspaceMigration,
        settings: { maxProjects: 5 },
        HARD_MAX_PROJECTS: 10,
        isRestoringWorkspace: false,
        setWorkspaceNotRestored: () => undefined,
        restoreSavedProjects: async () => {
          throw new Error('legacy projects must not restore');
        },
        activeProject: () => null,
        refreshProjectWorktrees: async () => undefined,
        restorePersistedSessions: async () => {
          throw new Error('legacy sessions must not restore');
        },
        invoke,
        currentBrowserTab: () => null,
        navigateBrowser: () => undefined,
        renderPaneWorkspace: () => undefined,
        refreshSidebar: () => undefined,
        refreshTabs: () => undefined,
        renderBrowserTabs: () => undefined,
        syncProjectBrowser: () => undefined,
        loadAgentSkills: () => undefined,
        saveWorkspaceNow: async () => {
          commands.push('workspace_save');
          return true;
        },
        startCovenPolling: () => undefined,
        installAgentControlUi: () => undefined,
        paneMetricsPollTimer: 0,
        clearInterval: () => undefined,
        setInterval: () => 1,
        refreshVisiblePaneMetrics: () => undefined,
        refreshStatusController: null,
        openAddProjectWhenEmpty: compileFunction<() => boolean>(functionSource('openAddProjectWhenEmpty'), {
          state, openAddProject: () => { addProjectOffers += 1; },
        }),
        flushDeferredStatusMessages: () => undefined,
      },
    );

    await boot({ home: '/home/tester' });

    expect(state.projects).toEqual([]);
    expect(state.activeProjectId).toBeNull();
    expect(storage.get('legacy-workspace')).toBe(legacy);
    expect(commands).toEqual(['workspace_load', 'native_project_reconcile']);
    // The status points at the folder picker, which Add a project opens.
    expect(addProjectOffers).toBe(1);
    expect(statuses.at(-1)).toEqual([
      'Legacy projects were preserved but cannot be opened automatically; reopen them with the folder picker.',
      'warn',
    ]);

    let nextId = 0;
    const addProject = compileFunction<(
      root: string,
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>>(
      functionSource('addProject'),
      {
        canonicalProjectPath: async (root: string) => root,
        state,
        settings: { maxProjects: 5 },
        HARD_MAX_PROJECTS: 10,
        showTerminalView: async () => true,
        makeProjectId: () => `project-${nextId += 1}`,
        assignActiveProjectId: (id: string) => { state.activeProjectId = id; },
        setActiveProject: async () => true,
        renderPaneWorkspace: () => undefined,
        refreshSidebar: () => undefined,
        refreshProjectWorktrees: async () => undefined,
        syncProjectBrowser: () => undefined,
        saveWorkspaceSoon: () => undefined,
        startCovenPolling: () => undefined,
        installAgentControlUi: () => undefined,
        setStatus: () => undefined,
      },
    );
    const openPickedFolder = compileFunction<() => Promise<void>>(
      openPickedFolderSource,
      {
        state,
        invoke,
        addProject,
        writeToActive: () => undefined,
      },
    );

    await openPickedFolder();

    expect(state.projects).toEqual([
      expect.objectContaining({
        id: 'project-1',
        root: '/legacy/repo',
        nativeAuthorityReady: true,
      }),
    ]);
    expect(commands).toEqual([
      'workspace_load',
      'native_project_reconcile',
      'native_project_open',
    ]);
    expect(storage.get('legacy-workspace')).toBe(legacy);
  });

  it('keeps protected launch kinds limited to Coven-only launches across the JS/Rust contract', () => {
    const legacyLaunchKind = ['coven', 'chat'].join('-');
    expect(mainJs).not.toContain(`"${legacyLaunchKind}"`);
    expect(mainJs).toContain('"coven-code"');
    expect(libRs).toContain('if !matches!(launch_kind, "coven-code" | "coven-attach")');

    const spawnAgentThread = functionSource('spawnAgentThread');
    expect(spawnAgentThread).toContain('acceptCovenLaunchReservation');
    expect(functionSource('acceptCovenLaunchReservation')).toContain(
      'thread.launch.launchKind = "coven-attach"',
    );

    const covenCliLaunch = functionSource('covenCliLaunch');
    expect(covenCliLaunch).toContain('launchKind: "coven-code"');
  });

  it('deduplicates canonical aliases while preserving the active project identity', async () => {
    let nextId = 0;
    const migrateProjectRoot = compileFunction<(
      project: Record<string, any>, oldRoot: string, canonicalRoot: string,
    ) => Record<string, any>>(functionSource('migrateProjectRoot'), {});
    const mergeRestoredProject = compileFunction<(
      target: Record<string, any>, incoming: Record<string, any>, preferIncoming: boolean,
    ) => Record<string, any>>(functionSource('mergeRestoredProject'), {});
    const restoreSavedProjects = compileFunction<(
      projects: Array<Record<string, unknown>>,
      activeId: string,
      limit: number,
    ) => Promise<{ projects: Array<Record<string, unknown>>; activeProjectId: string | null }>>(
      functionSource('restoreSavedProjects'),
      {
        sanitizeSavedProject: (saved: Record<string, unknown>) => ({
          ...saved,
          nativeAuthorityReady: false,
        }),
        canonicalProjectPath: async (root: string) => ({
          '/alias/repo': '/real/repo',
          '/real/repo': '/real/repo',
          '/other': '/other',
        }[root] || null),
        migrateProjectRoot,
        mergeRestoredProject,
        makeProjectId: () => `generated-${nextId += 1}`,
      },
    );

    const result = await restoreSavedProjects([
      {
        id: 'first', root: '/alias/repo', selectedWorktreePath: '/alias/repo', worktrees: [],
        browsersByWorktree: { '/alias/repo': { tabs: [{ id: 'first-tab' }], activeTabId: 'first-tab' } },
      },
      {
        id: 'active-alias', root: '/real/repo', selectedWorktreePath: '/real/repo', worktrees: [],
        browsersByWorktree: { '/real/repo': { tabs: [{ id: 'active-tab' }], activeTabId: 'active-tab' } },
      },
      { id: 'first', root: '/other' },
      { id: 'invalid', root: '/missing' },
    ], 'active-alias', 10);

    expect(result.projects).toHaveLength(2);
    expect(result.projects[0]).toMatchObject({
      id: 'first',
      root: '/real/repo',
      nativeAuthorityReady: false,
    });
    expect(result.projects[1]).toMatchObject({
      id: 'generated-1',
      root: '/other',
      nativeAuthorityReady: false,
    });
    expect((result.projects[0] as any).browsersByWorktree['/real/repo']).toEqual({
      tabs: [{ id: 'first-tab' }, { id: 'active-tab' }],
      activeTabId: 'active-tab',
    });
    expect(result.activeProjectId).toBe('first');
  });

  it('rekeys root-scoped state when an alias migrates to its canonical root', () => {
    const migrateProjectRoot = compileFunction<(
      project: Record<string, any>, oldRoot: string, canonicalRoot: string,
    ) => Record<string, any>>(functionSource('migrateProjectRoot'), {});
    const browser = {
      tabs: [{ id: 'tab-1', url: 'https://example.test', history: ['https://example.test'] }],
      activeTabId: 'tab-1',
    };
    const project = {
      root: '/alias/repo',
      selectedWorktreePath: '/alias/repo/packages/app',
      worktrees: [
        { path: '/alias/repo', collapsed: true },
        { path: '/alias/repo/packages/app', collapsed: false },
        { path: '/linked', collapsed: false },
      ],
      browsersByWorktree: {
        '/alias/repo': browser,
        '/alias/repo/packages/app': { tabs: [{ id: 'nested-tab' }], activeTabId: 'nested-tab' },
        '/linked': { tabs: [{ id: 'linked-tab' }], activeTabId: 'linked-tab' },
      },
    };

    migrateProjectRoot(project, '/alias/repo', '/real/repo');

    expect(project.root).toBe('/real/repo');
    expect(project.selectedWorktreePath).toBe('/real/repo/packages/app');
    expect(project.worktrees).toEqual([
      { path: '/real/repo', collapsed: true },
      { path: '/real/repo/packages/app', collapsed: false },
      { path: '/linked', collapsed: false },
    ]);
    expect(project.browsersByWorktree).toEqual({
      '/real/repo': browser,
      '/real/repo/packages/app': { tabs: [{ id: 'nested-tab' }], activeTabId: 'nested-tab' },
      '/linked': { tabs: [{ id: 'linked-tab' }], activeTabId: 'linked-tab' },
    });
  });

  it('merges every browser and worktree key with the active source winning collisions', () => {
    const mergeRestoredProject = compileFunction<(
      target: Record<string, any>, incoming: Record<string, any>, preferIncoming: boolean,
    ) => Record<string, any>>(functionSource('mergeRestoredProject'), {});
    const target = {
      root: '/real/repo', selectedWorktreePath: '/real/repo',
      worktrees: [
        { path: '/real/repo/nested', collapsed: false },
        { path: '/external', collapsed: false },
      ],
      browsersByWorktree: {
        '/real/repo/nested': { tabs: [{ id: 'same', title: 'old' }], activeTabId: 'same' },
        '/external': { tabs: [{ id: 'external-old' }], activeTabId: 'external-old' },
      },
    };
    const incoming = {
      root: '/real/repo', selectedWorktreePath: '/external',
      worktrees: [
        { path: '/real/repo/nested', collapsed: true },
        { path: '/incoming-external', collapsed: true },
      ],
      browsersByWorktree: {
        '/real/repo/nested': {
          tabs: [{ id: 'same', title: 'active' }, { id: 'new' }], activeTabId: 'new',
        },
        '/incoming-external': { tabs: [{ id: 'incoming-tab' }], activeTabId: 'incoming-tab' },
      },
    };

    mergeRestoredProject(target, incoming, true);

    expect(target.selectedWorktreePath).toBe('/external');
    expect(target).not.toHaveProperty('layout');
    expect(target.worktrees).toEqual([
      { path: '/real/repo/nested', collapsed: true },
      { path: '/external', collapsed: false },
      { path: '/incoming-external', collapsed: true },
    ]);
    expect(target.browsersByWorktree).toEqual({
      '/real/repo/nested': {
        tabs: [{ id: 'same', title: 'active' }, { id: 'new' }], activeTabId: 'new',
      },
      '/external': { tabs: [{ id: 'external-old' }], activeTabId: 'external-old' },
      '/incoming-external': { tabs: [{ id: 'incoming-tab' }], activeTabId: 'incoming-tab' },
    });
  });
});
