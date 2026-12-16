import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDesktopCommandSurface } from './support/desktopCompositionRoot.js';
import { desktopSourceDefining } from './support/desktopRustSurface.js';

const root = process.cwd();
const indexHtml = readFileSync(join(root, 'native/desktop/psyche-build-tauri/web/index.html'), 'utf8');
const mainJs = readFileSync(join(root, 'native/desktop/psyche-build-tauri/web/main.js'), 'utf8');
const styles = readFileSync(join(root, 'native/desktop/psyche-build-tauri/web/styles.css'), 'utf8');
// Git control moved to `git_control` in #197 slice 4 while the handler
// registration stayed in the composition root, so this reads both. The module
// is resolved by a function it defines rather than by a path.
const tauri = [
  readDesktopCommandSurface(),
  desktopSourceDefining('git_command'),
].join('\n');
const sessionModel = readFileSync(
  join(root, 'native/desktop/psyche-build-tauri/web/sessions/session-model.mjs'),
  'utf8',
);

function functionSource(source: string, name: string) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const syncStart = source.indexOf(`function ${name}(`);
  const start = asyncStart === -1 ? syncStart : asyncStart;
  if (start === -1) throw new Error(`missing function ${name}`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function titlebarHtml(source: string) {
  const match = source.match(/<header class="titlebar"[\s\S]*?<\/header>/);
  if (!match) throw new Error('missing titlebar');
  return match[0];
}

function sidebarHeadHtml(source: string) {
  const match = source.match(/<div class="sidebar-head">([\s\S]*?)<\/div>/);
  if (!match) throw new Error('missing sidebar-head');
  return match[0];
}

function buttonHtml(source: string, id: string) {
  const match = source.match(
    new RegExp(`<button[^>]*id="${escapeRegExp(id)}"[^>]*>[\\s\\S]*?<\\/button>`),
  );
  if (!match) throw new Error(`missing button ${id}`);
  return match[0];
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileFunction<T extends (...args: never[]) => unknown>(
  source: string,
  name: string,
  dependencies: Record<string, unknown>,
) {
  const names = Object.keys(dependencies);
  const values = Object.values(dependencies);
  return Function(
    ...names,
    `"use strict"; return (${functionSource(source, name)});`,
  )(...values) as T;
}

function ruleBlock(source: string, selector: string) {
  const match = source.match(
    new RegExp(`(^|\\n)${escapeRegExp(selector)}\\s*\\{([^}]*)\\}`, 's'),
  );
  return match?.[2] ?? null;
}

function createMockButton() {
  const attributes = new Map<string, string>();
  return {
    hidden: false,
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    getAttribute(name: string) {
      return attributes.get(name) ?? null;
    },
  };
}

describe('Tauri project/worktree/pane rail', () => {
  it('uses an accessible Hide pane control in every canvas-pane header', () => {
    expect(mainJs).toMatch(/function createPaneHideButton\(surface\)/);
    const hideControl = functionSource(mainJs, 'createPaneHideButton');
    expect(hideControl).toContain('terminal-pane-hide');
    expect(hideControl).toContain('"Hide pane"');
    expect(hideControl).toContain('hideCanvasSurface(surface)');

    for (const name of ['mountToolPane', 'mountFilesPane', 'mountBrowserPane', 'mountTerminal']) {
      const mount = functionSource(mainJs, name);
      expect(mount).toContain('createPaneHideButton(');
      expect(mount).not.toContain('cyclePaneSpan(');
    }
    expect(styles).toContain('.terminal-pane-hide');
    expect(styles).not.toContain('.terminal-pane-span');
  });

  it('ships the Dia-inspired two-zone native shell and pinned sidebar controls', () => {
    const titlebar = titlebarHtml(indexHtml);
    const sidebarHead = sidebarHeadHtml(indexHtml);
    const railNewSessionButton = buttonHtml(sidebarHead, 'rail-new-tab');

    expect(indexHtml).toContain('class="sidebar-controls" id="sidebar-session-controls"');
    expect(indexHtml).not.toContain('id="sidebar-settings"');
    expect(indexHtml).toContain('class="sidebar-resize"');
    expect(indexHtml).toMatch(
      /id="sidebar-resize"[^>]*role="separator"[^>]*aria-orientation="vertical"/,
    );
    expect(titlebar).toContain('class="titlebar-sidebar"');
    expect(titlebar).toContain('class="titlebar-workspace"');
    // No logo or name: the lights, the toggle and the view switch say enough.
    expect(titlebar).not.toContain('<img');
    expect(titlebar).not.toMatch(/titlebar-brand|>Psyche</);
    expect(titlebar).toContain('id="sidebar-collapse"');
    expect(indexHtml).not.toMatch(/\sonerror=/);
    for (const removedId of [
      'daemon-status',
      'shell-status',
      'help-toggle',
      'back',
      'forward',
      'reload',
      'url',
      'open-external',
    ]) {
      expect(titlebar).not.toContain(`id="${removedId}"`);
    }

    expect(indexHtml).not.toContain('id="session-search"');
    expect(styles).not.toMatch(/\.session-search(?:\s|\{|\.)/);
    expect(styles).not.toMatch(/\.session-search-wrap(?:\s|\{|\.)/);

    expect(sidebarHead).toContain('id="rail-new-tab"');
    expect(sidebarHead).not.toContain('id="sidebar-collapse"');
    expect(indexHtml).not.toContain('session-filter-btn');
    expect(indexHtml).not.toContain('aria-label="Sidebar sections"');
    expect(indexHtml).not.toContain('data-sidebar-tab=');
    expect(railNewSessionButton).toContain('new-session-button');
    expect(railNewSessionButton).toContain('aria-label="Create a new session"');
    expect(railNewSessionButton).toContain('aria-haspopup="menu"');
    expect(railNewSessionButton).toContain('aria-expanded="false"');
    expect(railNewSessionButton).toContain('aria-controls="new-pane-menu"');
    expect(railNewSessionButton).toContain('New Session');
    expect(railNewSessionButton).not.toContain('<svg');
    // The title bar's switch replaced the Files view's own way back.
    expect(indexHtml).not.toContain('files-back');
    expect(titlebar).not.toContain('agent-control-toggle');
    expect(titlebar).not.toContain('gpu-diagnostics');

    // The sidebar is a single list: no session type filter toolbar.
    expect(indexHtml).not.toContain('session-filter-row');
    expect(indexHtml).not.toContain('data-session-filter=');
    expect(indexHtml).not.toContain('session-legend-button');
    expect(indexHtml).not.toContain('session-status-legend');
    expect(indexHtml).not.toContain('Session status legend');
    expect(indexHtml).toMatch(
      /id="session-list"[^>]*role="tree"[^>]*aria-label="Sessions by project, branch, and category"/,
    );
    const renderSessionList = functionSource(mainJs, 'renderSessionList');
    expect(renderSessionList).toContain('sessionListEl.setAttribute("role", "tree")');
    expect(renderSessionList).toMatch(
      /sessionListEl\.setAttribute\(\s*"aria-label",\s*"Sessions by project, branch, and category"\s*\)/,
    );
    expect(renderSessionList).toContain('sessionListEl.setAttribute("aria-multiselectable", "true")');
    expect(renderSessionList).toContain('sessionListEl.removeAttribute("aria-multiselectable")');
    expect(indexHtml).toMatch(/id="rail-new-tab"[^>]*aria-label="Create a new session"/);
    expect(titlebar).toMatch(/id="sidebar-collapse"[^>]*aria-label="Collapse sidebar"/);
  });

  it('retains browser controls under the browser surface but not in the native titlebar', () => {
    const titlebar = titlebarHtml(indexHtml);
    const browserSurface = indexHtml.match(
      /<div class="browser-surface" id="browser-surface">[\s\S]*?<div id="preview"/,
    )?.[0] ?? '';

    for (const id of ['back', 'forward', 'reload', 'url', 'open-external']) {
      expect(browserSurface).toContain(`id="${id}"`);
      expect(titlebar).not.toContain(`id="${id}"`);
    }
  });

  it('marks both titlebar zones as drag regions while keeping the sidebar toggle clickable', () => {
    const titlebar = titlebarHtml(indexHtml);
    const sidebarShell = titlebar.match(/<div class="titlebar-sidebar"[\s\S]*?<\/div>/)?.[0] ?? '';

    expect(titlebar).toContain('<header class="titlebar" data-tauri-drag-region>');
    expect(titlebar).toContain('<div class="titlebar-sidebar" data-tauri-drag-region>');
    expect(titlebar).toContain('<div class="titlebar-workspace" data-tauri-drag-region>');
    expect(sidebarShell).toContain('<span class="traffic-gutter" aria-hidden="true"></span>');
    expect(ruleBlock(styles, '.titlebar-sidebar-toggle')).toMatch(/-webkit-app-region:\s*no-drag;/);
  });

  it('keeps the workspace flex-aligned and the sidebar toggle fully inside it', () => {
    expect(styles).toMatch(
      /\.titlebar-workspace\s*\{[\s\S]*?position:\s*relative;[\s\S]*?display:\s*flex;[\s\S]*?align-items:\s*center;[\s\S]*?padding:\s*0 12px 0 10px;/,
    );
    expect(ruleBlock(styles, '.titlebar-sidebar-toggle')).toMatch(/position:\s*relative;/);
    expect(ruleBlock(styles, '.titlebar-sidebar-toggle')).toMatch(/left:\s*auto;/);
    expect(ruleBlock(styles, '.titlebar-sidebar-toggle')).toMatch(/top:\s*auto;/);
    expect(ruleBlock(styles, '.titlebar-sidebar-toggle')).toMatch(/transform:\s*none;/);
  });

  it('uses the updated 44px titlebar height', () => {
    expect(ruleBlock(styles, ':root')).toMatch(/--titlebar-h:\s*44px;/);
  });

  it('hides the agent control count at zero despite its badge display', () => {
    expect(indexHtml).toContain('<span id="agent-control-count" hidden>0</span>');
    expect(ruleBlock(styles, '.agent-control-toggle span')).toMatch(/display:\s*inline-grid;/);
    expect(ruleBlock(styles, '.agent-control-toggle span[hidden]')).toMatch(/display:\s*none;/);
  });

  it('keeps the agent control button intrinsically sized to its label', () => {
    expect(ruleBlock(styles, '.composer-btn.agent-control-toggle')).toMatch(/width:\s*auto;/);
    expect(ruleBlock(styles, '.composer-btn.agent-control-toggle')).toMatch(
      /padding-inline:\s*9px;/,
    );
  });

  it('opens Files without taking focus when the caller keeps it', () => {
    const open = (options?: { focus: boolean }) => {
      const refresh = { hidden: false, focus: vi.fn() };
      const document = {
        activeElement: null as unknown,
        getElementById: (id: string) => (id === 'files-refresh' ? refresh : null),
      };
      refresh.focus.mockImplementation(() => { document.activeElement = refresh; });
      const setSidebarView = compileFunction<(name: string, options?: { focus: boolean }) => string>(
        mainJs,
        'setSidebarView',
        {
          sidebarView: 'sessions',
          sidebarSessionControlsEl: { hidden: false },
          sessionListEl: { hidden: false },
          sidebarFilesEl: { hidden: true },
          syncSidebarSwitch: vi.fn(),
          closeNewPaneMenu: vi.fn(),
          syncFilesPanelScope: vi.fn(),
          requestAnimationFrame: (run: () => void) => run(),
          document,
        },
      );
      expect(setSidebarView('files', options)).toBe('files');
      return refresh.focus;
    };
    expect(open()).toHaveBeenCalledOnce();
    expect(open({ focus: false })).not.toHaveBeenCalled();
  });

  it('switches the sidebar between sessions and project files from the title bar', async () => {
    const titlebar = titlebarHtml(indexHtml);
    expect(titlebar).toMatch(/role="group" aria-label="Sidebar view"/);
    expect(titlebar).toMatch(/data-sidebar-view="sessions"[^>]*aria-label="Sessions" aria-pressed="true"/);
    expect(titlebar).toMatch(/data-sidebar-view="files"[^>]*aria-label="Project files" aria-pressed="false"/);

    const press = async (view: string, sidebarView: string, project: { id: string } | null) => {
      const calls = {
        showSessionsSidebar: vi.fn(),
        showProjectFiles: vi.fn(() => Promise.resolve(true)),
        setSidebarView: vi.fn(),
      };
      const focus = vi.fn();
      await compileFunction<(view: string, button: { focus: () => void }) => Promise<void>>(
        mainJs,
        'switchSidebarView',
        {
          ...calls,
          sidebarView,
          activeProject: () => project,
          document: { activeElement: null },
        },
      )(view, { focus });
      return { ...calls, focus };
    };

    const files = await press('files', 'sessions', { id: 'p1' });
    // The view is told not to take focus, so the switch keeps it without a
    // second move that a screen reader would announce.
    expect(files.showProjectFiles).toHaveBeenCalledWith('p1', { focus: false });
    expect(files.focus).toHaveBeenCalledOnce();
    // With no project open, Files still opens and shows its own empty state.
    const empty = await press('files', 'sessions', null);
    expect(empty.setSidebarView).toHaveBeenCalledWith('files', { focus: false });
    const sessions = await press('sessions', 'files', { id: 'p1' });
    expect(sessions.showSessionsSidebar).toHaveBeenCalledWith({ focus: false });
    expect(sessions.focus).toHaveBeenCalledOnce();
    // Pressing the current view does nothing.
    const same = await press('files', 'files', { id: 'p1' });
    expect(same.showProjectFiles).not.toHaveBeenCalled();
    expect(same.focus).not.toHaveBeenCalled();
  });

  it('keeps the view switch in step however the sidebar view changes', () => {
    const button = (view: string) => ({
      dataset: { sidebarView: view },
      pressed: '',
      setAttribute(_name: string, value: string) { this.pressed = value; },
    });
    const buttons = [button('sessions'), button('files')];
    const sync = compileFunction<(view: string) => void>(mainJs, 'syncSidebarSwitch', {
      document: { querySelectorAll: () => buttons },
    });
    sync('files');
    expect(buttons.map((entry) => entry.pressed)).toEqual(['false', 'true']);
    sync('sessions');
    expect(buttons.map((entry) => entry.pressed)).toEqual(['true', 'false']);
    expect(functionSource(mainJs, 'setSidebarView')).toContain('syncSidebarSwitch(sidebarView)');
  });

  it('syncs the titlebar sidebar toggle with the collapsed state', () => {
    const sidebarCollapseEl = createMockButton();
    const syncSidebarToggleState = compileFunction<
      (collapsed: boolean) => void
    >(mainJs, 'syncSidebarToggleState', {
      sidebarCollapseEl,
    });

    syncSidebarToggleState(true);
    expect(sidebarCollapseEl.getAttribute('aria-label')).toBe('Expand sidebar');
    expect(sidebarCollapseEl.getAttribute('title')).toBe('Expand sidebar (⌘B)');
    expect(sidebarCollapseEl.getAttribute('aria-pressed')).toBe('true');

    syncSidebarToggleState(false);
    expect(sidebarCollapseEl.getAttribute('aria-label')).toBe('Collapse sidebar');
    expect(sidebarCollapseEl.getAttribute('title')).toBe('Collapse sidebar (⌘B)');
    expect(sidebarCollapseEl.getAttribute('aria-pressed')).toBe('false');
  });

  it('routes sidebar state changes and handlers through the shared toggle helper', () => {
    const closeNewPaneMenu = vi.fn();
    const scheduleSidebarLayout = vi.fn();
    const appEl = { dataset: { sidebar: 'open' as 'open' | 'collapsed' } };
    const setSidebarOpen = compileFunction<(open: boolean) => void>(mainJs, 'setSidebarOpen', {
      appEl,
      pendingSidebarOpen: null,
      closeNewPaneMenu,
      scheduleSidebarLayout,
    });

    setSidebarOpen(true);
    setSidebarOpen(false);
    expect(closeNewPaneMenu).toHaveBeenCalledTimes(1);
    expect(scheduleSidebarLayout).toHaveBeenCalledTimes(2);
    expect(mainJs).toContain('onRailClick("sidebar-collapse", function () { toggleSidebar(); });');
  });

  it('hides the macOS traffic lights while the sidebar is collapsed', async () => {
    const invoke = vi.fn(() => Promise.resolve());
    const appEl = { dataset: { sidebar: 'open' } };
    const layout = (pendingSidebarOpen: boolean | null, pendingSidebarWidth: number | null) =>
      compileFunction<() => void>(mainJs, 'scheduleSidebarLayout', {
        appEl,
        pendingSidebarOpen,
        pendingSidebarWidth,
        document: { documentElement: { style: { setProperty: vi.fn() } } },
        terminalFrameScheduler: { schedule: (_key: string, run: () => void) => run() },
        syncSidebarToggleState: vi.fn(),
        syncWindowControls: compileFunction(mainJs, 'syncWindowControls', { invoke, console }),
        scheduleTerminalPaneFits: vi.fn(),
        scheduleBrowserBounds: vi.fn(),
        syncSessionListScroll: vi.fn(),
      })();

    layout(false, null);
    expect(appEl.dataset.sidebar).toBe('collapsed');
    expect(invoke).toHaveBeenLastCalledWith('window_controls_set_visible', { visible: false });

    layout(true, null);
    expect(appEl.dataset.sidebar).toBe('open');
    expect(invoke).toHaveBeenLastCalledWith('window_controls_set_visible', { visible: true });

    // Dragging the sidebar's width is not an open or close.
    layout(null, 300);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('keeps the sidebar working when the window controls cannot be changed', async () => {
    const warn = vi.fn();
    const syncWindowControls = compileFunction<(visible: boolean) => void>(
      mainJs,
      'syncWindowControls',
      { invoke: () => Promise.reject(new Error('unavailable')), console: { warn } },
    );

    expect(() => syncWindowControls(false)).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  });

  it('shows the traffic lights again before a reloaded page draws its open sidebar', () => {
    // index.html always starts open, so a reload while collapsed must not
    // leave the window without its close button.
    expect(indexHtml).toContain('data-sidebar="open"');
    const app = readFileSync(
      join(process.cwd(), 'native/desktop/psyche-build-tauri/src-tauri/src/app.rs'),
      'utf8',
    );
    const pageLoad = app.match(/\.on_page_load\([\s\S]*?\.invoke_handler/)?.[0] ?? '';
    expect(pageLoad).toContain('platform::set_window_controls_visible(&webview.window(), true)');
    expect(app).toMatch(/\n\s*window_controls_set_visible,/);
  });

  it('collapses the sidebar to nothing: the titlebar toggle is the only way back', () => {
    // No mini rail, no second expand button: the card meets the window edge.
    expect(indexHtml).not.toMatch(/id="sidebar-mini"|id="sidebar-expand"|class="mini-rail/);
    expect(mainJs).not.toMatch(/sidebar-mini|sidebar-expand|sidebarMiniEl|sidebarExpandEl/);
    expect(styles).not.toMatch(/mini-rail|sidebar-mini/);
    expect(indexHtml).toMatch(/<button\s+id="sidebar-collapse"\s+class="titlebar-sidebar-toggle"/);
  });

  it('discovers canonical Git worktrees through a read-only native command', () => {
    expect(tauri).toMatch(/fn\s+git_worktrees\(root:\s*String\)\s*->\s*Result<Vec<GitWorktree>/);
    expect(tauri).toMatch(/"worktree",\s*"list",\s*"--porcelain"/);
    expect(tauri).toMatch(/\n\s*git_worktrees,/);
  });

  const refresh = readFileSync('native/desktop/psyche-build-tauri/web/workspace/worktree-refresh.mjs', 'utf8');

  it('refreshes worktrees without replacing local presentation state', () => {
    expect(mainJs).toMatch(/function\s+refreshProjectWorktrees\(project, options\)/);
    expect(mainJs).toContain('PsycheWorkspace.refreshProjectWorktrees(project, options,');
    expect(refresh).toMatch(/invoke\("git_worktrees", request\)\.then\(/);
    expect(refresh).toMatch(/invoke\("git_worktrees",\s*\{\s*root:\s*project\.root\s*\}\)/);
    expect(refresh).toMatch(/project\.worktrees\s*=\s*mergeWorktreePresentationState\(/);
  });

  it('ships workspace v2 enabled with an environment rollback switch', () => {
    expect(tauri).toMatch(/native_workspace_v2:\s*bool/);
    expect(tauri).toMatch(/feature_flag_enabled\("PSYCHE_NATIVE_WORKSPACE_V2",\s*true\)/);
    expect(refresh).toMatch(/state\.env\.native_workspace_v2\s*===\s*false/);
    expect(refresh).toMatch(/assignSelectedWorktreePath\(project,\s*project\.root\)/);
  });

  it('renders project, worktree, then pane rows and scopes new panes to selection', () => {
    expect(mainJs).toMatch(/session-project/);
    expect(mainJs).toMatch(/session-branch/);
    expect(mainJs).toMatch(/PsycheSessions\.buildSidebarProjectModel/);
    expect(sessionModel).toMatch(/session\?\.worktreePath/);
    expect(sessionModel).toMatch(/owningWorktree\(worktrees, cwd\)/);
    expect(mainJs).toMatch(/function\s+selectedWorktree\(project\)/);
    expect(mainJs).toMatch(/projectRoot:\s*project\s*&&\s*project\.root/);
    expect(mainJs).toMatch(/cwd:\s*worktree\s*&&\s*worktree\.path/);
    expect(styles).toMatch(/\.session-worktree-head\s*\{/);
    expect(styles).toMatch(/\.session-worktree-group\s*\{/);
  });

  it('builds the sessions tree through reusable DOM helpers', () => {
    for (const helper of [
      'attachTooltip',
      'createDisclosure',
      'createStatusIndicator',
      'createCategoryLabel',
    ]) {
      expect(mainJs).toContain(`function ${helper}(`);
    }
    const renderer = functionSource(mainJs, 'renderSessionList');
    expect(renderer).toContain('PsycheSessions.createBranchGroup(');
    expect(renderer).toContain('PsycheSessions.createProjectGroup(');
    expect(renderer).toContain('PsycheSessions.createSessionRow(');
    expect(renderer).toContain('projectParts.disclosure.addEventListener("click"');
    expect(renderer).toContain('branchParts.disclosure.addEventListener("click"');
    expect(renderer).toContain('saveWorkspaceSoon();');
    for (const handler of ['wireLocalRow', 'wireCovenRow']) {
      expect(renderer).toContain(handler + '(');
      const source = functionSource(mainJs, handler);
      expect(source).toContain('settings.selectedSessionKey = rowModel.selectionKey;');
      expect(source).toContain('saveSettings();');
    }
  });

  it('scopes browser tabs to the selected worktree and migrates project browser state', () => {
    expect(mainJs).toMatch(/browsersByWorktree/);
    expect(mainJs).toMatch(/ensureBrowserModel\(project,\s*workspaceRoot\)/);
    expect(mainJs).toMatch(/workspaceRoot\s*\|\|\s*activeWorkspaceRoot\(project\)/);
    expect(mainJs).toMatch(/saved\.browsersByWorktree/);
    expect(mainJs).toMatch(/saved\.browser/);

    const activateWorktree = functionSource(mainJs, 'activateProjectWorktree');
    const selection = activateWorktree.indexOf(
      'assignSelectedWorktreePath(project, worktreePath);',
    );
    expect(selection).toBeGreaterThan(-1);
    for (const sync of [
      'renderPaneWorkspace({ preserveTerminalFocus: false });',
      'renderGitSurface();',
      'refreshSidebar();',
      'syncProjectBrowser();',
      'saveWorkspaceSoon();',
    ]) {
      expect(activateWorktree.indexOf(sync)).toBeGreaterThan(selection);
    }

    const renderSessionList = functionSource(mainJs, 'renderSessionList');
    const clickStart = renderSessionList.indexOf('branchParts.group.addEventListener("click"');
    const clickEnd = renderSessionList.indexOf('branchParts.group.addEventListener("dblclick"');
    expect(renderSessionList.slice(clickStart, clickEnd)).toContain(
      'await activateProjectWorktree(project, worktree.path)',
    );

    const contextMenuStart = renderSessionList.indexOf(
      'branchParts.head.addEventListener("contextmenu"',
    );
    const contextMenuEnd = renderSessionList.indexOf(
      'if (branchModel.expanded) {',
    );
    const worktreeContextMenu = renderSessionList.slice(contextMenuStart, contextMenuEnd);
    expect(worktreeContextMenu).toContain('label: "Open Coven CLI"');
    expect(worktreeContextMenu).toContain(
      'await activateProjectWorktree(project, worktree.path)',
    );
  });

  it('supports keyboard traversal, collapse controls, and attention badges', () => {
    for (const helper of [
      'visibleSessionTreeItems',
      'focusSessionTreeItem',
      'parentSessionTreeItem',
      'firstChildSessionTreeItem',
      'toggleSessionTreeDisclosure',
      'activateSessionTreeItem',
      'handleSessionTreeKeydown',
    ]) {
      expect(mainJs).toContain(`function ${helper}(`);
    }
    expect(mainJs).toContain('sessionListEl.addEventListener("keydown", handleSessionTreeKeydown)');
    expect(mainJs).toContain('event.key === "ArrowDown"');
    expect(mainJs).toContain('event.key === "ArrowUp"');
    expect(mainJs).toContain('event.key === "Home"');
    expect(mainJs).toContain('event.key === "End"');
    expect(mainJs).toContain('event.key === "ArrowLeft"');
    expect(mainJs).toContain('event.key === "ArrowRight"');
    expect(mainJs).toContain('event.key === "Enter"');
    expect(mainJs).toContain('event.key === " "');
    expect(mainJs).toContain('event.key === "Escape"');
    expect(mainJs).toContain('"[data-tree-item]"');
    expect(mainJs).not.toContain('"[data-tree-item], .session-close"');
    expect(mainJs).toContain('row.setAttribute("aria-keyshortcuts", "Delete")');
    expect(mainJs).toContain('close.setAttribute("tabindex", "-1")');
    expect(mainJs).toContain('if (event.key !== "Delete") return;');
    expect(mainJs).toContain('armLocalClose();');
    expect(mainJs).not.toContain('dismissLocalRow');
    expect(mainJs).toContain('if (index === -1) return;');
    const groups = readFileSync('native/desktop/psyche-build-tauri/web/sessions/session-groups.mjs', 'utf8');
    expect(groups).toContain('session-attention-badge');
    expect(styles).toMatch(/\.session-attention-badge\s*\{/);

    const closeRule = styles.match(/\.session-close\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(closeRule).toMatch(/opacity:\s*1;/);
    expect(styles).not.toMatch(
      /\.session-row-wrap:(?:hover|focus-within)\s+\.session-close[^}]*opacity:/,
    );
    expect(styles).not.toMatch(/\.session-close:focus-visible\s*\{[^}]*opacity:/);

    const localRow = functionSource(mainJs, 'wireLocalRow');
    expect(localRow).toContain('function armLocalClose()');
    expect(localRow).toContain('armSessionClose(');
    expect(localRow).toContain('"inspected Coven recovery for " + thread.name');
    expect(localRow).toContain('return requestThreadClose(thread);');
    expect(localRow).toContain('return resolveCovenLaunchRecovery(thread);');
    expect(localRow).toContain('resolvesCovenRecovery ? "Resolve" : "Close"');
    expect(localRow).toContain('localSessionContextActions(');
    expect(localRow).toContain('hide: function () { hideThread(thread.id); }');
  });

  it('wires persisted sidebar filters and summaries without the removed search chrome', () => {
    const renderSessionList = functionSource(mainJs, 'renderSessionList');

    expect(indexHtml).not.toContain('session-search');
    expect(mainJs).not.toContain('var sessionSearchEl');
    expect(mainJs).not.toContain('var sessionFilter');
    expect(mainJs).not.toContain('var sessionSearchRestoreKey');
    expect(mainJs).not.toContain('sessionSearchEl.addEventListener');
    expect(mainJs).not.toContain('sessionSearchEl.focus()');
    expect(mainJs).not.toContain('sessionSearchEl.select()');
    expect(mainJs).not.toMatch(/\bsidebarTab\b/);
    expect(mainJs).toContain('var sidebarView = "sessions";');
    expect(mainJs).toContain('function setSidebarView(name, options)');
    expect(mainJs).toContain('var sessionTypeFilter = settings.sessionFilter;');
    expect(mainJs).toContain('function setSessionTypeFilter(value, options)');
    expect(mainJs).toContain('settings.sessionFilter = sessionTypeFilter;');
    expect(mainJs).toContain('setSidebarView("sessions");');
    expect(mainJs).toContain('setSessionTypeFilter(settings.sessionFilter, { persist: false });');
    expect(mainJs).toContain('Reset filter');
    expect(mainJs).not.toContain('Clear search');
    expect(mainJs).not.toContain('settings.sessionSearch');
    expect(renderSessionList).toContain('var currentSearchQuery = "";');
    expect(renderSessionList).not.toContain('var needle =');
    expect(renderSessionList).toContain('sessionTypeFilter !== "all"');
    expect(renderSessionList).toContain('"No sessions match the " + sessionTypeFilter + " filter."');
    expect(styles).not.toMatch(/\.session-filter(?:-row)?\b/);
    expect(mainJs).not.toContain('document.querySelectorAll("[data-session-filter]"),\n    function (button) {\n      button.addEventListener("click"');
  });

  it('validates sidebar settings and persists collapsed project state', () => {
    const loadSettingsSource = functionSource(mainJs, 'loadSettings');
    const saveSettingsSource = functionSource(mainJs, 'saveSettings');
    const persistableProjectSource = functionSource(mainJs, 'persistableProject');
    const sanitizeSavedProjectSource = functionSource(mainJs, 'sanitizeSavedProject');
    const mergeRestoredProjectSource = functionSource(mainJs, 'mergeRestoredProject');

    expect(loadSettingsSource).not.toContain('sidebarTab');
    expect(loadSettingsSource).toMatch(/sessionFilter:\s*"all"/);
    expect(loadSettingsSource).toMatch(/selectedSessionKey:\s*""/);
    // A filter persisted before the toolbar was removed must not keep hiding
    // sessions with no visible way to reset it.
    expect(loadSettingsSource).not.toContain('saved.sessionFilter');
    expect(loadSettingsSource).toMatch(
      /selectedSessionKey:\s*typeof saved\.selectedSessionKey\s*===\s*"string"\s*\?\s*saved\.selectedSessionKey\.slice\(0,\s*1024\)\s*:\s*""/,
    );

    expect(saveSettingsSource).not.toContain('sidebarTab');
    expect(saveSettingsSource).toContain(
      'settings.sessionFilter = PsycheSessions.normalizeSidebarFilter(settings.sessionFilter)',
    );
    expect(saveSettingsSource).toMatch(
      /settings\.selectedSessionKey\s*=\s*typeof settings\.selectedSessionKey\s*===\s*"string"\s*\?\s*settings\.selectedSessionKey\.slice\(0,\s*1024\)\s*:\s*""/,
    );

    expect(persistableProjectSource).toContain('collapsed: !!project.collapsed');
    expect(sanitizeSavedProjectSource).toContain('collapsed: saved.collapsed === true');
    expect(mergeRestoredProjectSource).toMatch(
      /if\s*\(preferIncoming\)\s*\{[\s\S]*target\.collapsed\s*=\s*incoming\.collapsed;/,
    );
  });

  it('keeps the previous release\'s appearance in storage so a rollback restores it', () => {
    const storage = new Map<string, string>();
    const localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    };
    const api = Function(
      'localStorage', 'PsycheSessions',
      `"use strict";
      var SETTINGS_KEY = "psyche.tauri.settings.v1";
      var DEFAULT_THEME = "coven", DEFAULT_BG_OPACITY = 0.94, MIN_BG_OPACITY = 0.5, MAX_BG_OPACITY = 1;
      var HARD_MAX_PROJECTS = 10, HARD_MAX_BROWSER_TABS_PER_PROJECT = 10;
      ${functionSource(mainJs, 'clampInt')}
      ${functionSource(mainJs, 'clampFloat')}
      ${functionSource(mainJs, 'loadSettings')}
      var settings = loadSettings();
      ${functionSource(mainJs, 'saveSettings')}
      return { settings: settings, saveSettings: saveSettings };`,
    );
    const previousRelease = {
      maxProjects: 5, maxBrowserTabsPerProject: 4, bgOpacity: 0.6, theme: 'midnight',
      solidBg: false, sessionFilter: 'agents', selectedSessionKey: 'old',
    };
    storage.set('psyche.tauri.settings.v1', JSON.stringify(previousRelease));
    const { settings, saveSettings } = api(localStorage, { normalizeSidebarFilter: (value: string) => value });

    // This release runs on the Coven appearance and an unfiltered sidebar...
    expect(settings).toMatchObject({ theme: 'coven', solidBg: true, sessionFilter: 'all', maxProjects: 5 });
    settings.selectedSessionKey = 'new';
    saveSettings();
    // ...but persisting leaves the earlier choices for a rollback to find.
    expect(JSON.parse(storage.get('psyche.tauri.settings.v1')!)).toEqual({
      ...previousRelease,
      selectedSessionKey: 'new',
    });
    expect(settings).toMatchObject({ theme: 'coven', solidBg: true });

    // A fresh install has nothing to keep and stores this release's values.
    storage.clear();
    saveSettings();
    expect(JSON.parse(storage.get('psyche.tauri.settings.v1')!)).toMatchObject({ theme: 'coven', solidBg: true });
  });

  it('offers reversible session context actions and labels destructive close explicitly', () => {
    expect(mainJs).toMatch(/function\s+hideThread\(id\)/);
    expect(mainJs).toMatch(/function\s+reopenThreads\(projectId,\s*worktreePath\)/);
    expect(mainJs).toMatch(/function\s+duplicateThread\(thread\)/);
    expect(mainJs).toMatch(/row\.addEventListener\("contextmenu"/);
    expect(mainJs).toContain('label: "Hide"');
    expect(mainJs).toContain('label: "Interrupt"');
    expect(mainJs).toContain('label: "Stop and close"');
    expect(mainJs).toContain('label: "Open Coven CLI"');
    expect(mainJs).toContain('" hidden session"');
    expect(styles).toMatch(/\.session-context-menu\s*\{/);
    expect(styles).toMatch(/\.session-context-item\.danger\s*\{/);
  });
});
