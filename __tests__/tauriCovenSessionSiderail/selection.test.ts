import { describe, expect, it, vi } from 'vitest';
import {
  mainJs,
  indexHtml,
  extractFunctionSource,
  FakeEvent,
  createRenderer,
  descendants,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  it('renders session metadata without sidebar query highlighting', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche', name: 'PSYCHE-BUILD', root: '/repo/psyche-build',
        worktrees: [{
          path: '/repo/psyche-build', branch: 'feat/agent-search',
          is_main: true, dirty: false, missing: false,
        }],
      }],
      sessions: [{
        id: 'daemon', projectRoot: '/repo/psyche-build', cwd: '/repo/psyche-build',
        title: 'Release agent', harness: 'codex', status: 'waiting',
        labels: ['source:psyche-build'],
      }],
      composerQuery: '? reply',
    });

    renderer.render();

    const status = renderer.sessionListEl.querySelector('.session-status-label');
    expect(status?.textContent).toBe('REPLY');
    expect(descendants(status!).filter((element) => element.tagName === 'MARK')
      .map((element) => element.textContent)).toEqual([]);

    renderer.composerInputEl.value = '? coven';
    renderer.render();
    const meta = renderer.sessionListEl.querySelector('.session-meta');
    expect(meta?.textContent).toContain('Coven');
    expect(descendants(meta!).filter((element) => element.tagName === 'MARK')
      .map((element) => element.textContent)).toEqual([]);
  });

  it('renders accurate filter-only summaries and reset actions', () => {
    const renderer = createRenderer({
      projects: [
        {
          id: 'psyche', name: 'PSYCHE-BUILD', root: '/repo/psyche-build',
          worktrees: [{
            path: '/repo/psyche-build', branch: 'main',
            is_main: true, dirty: false, missing: false,
          }],
        },
        {
          id: 'coven', name: 'COVEN-CAVE', root: '/repo/coven-cave',
          worktrees: [{
            path: '/repo/coven-cave', branch: 'main',
            is_main: true, dirty: false, missing: false,
          }],
        },
        {
          id: 'chat', name: 'CHAT', root: '/repo/chat',
          worktrees: [{
            path: '/repo/chat', branch: 'main',
            is_main: true, dirty: false, missing: false,
          }],
        },
      ],
      threads: [
        { id: 'psyche-shell', projectId: 'psyche', worktreePath: '/repo/psyche-build',
          name: 'Search worker', kind: 'shell', status: 'running' },
        { id: 'chat-agent', projectId: 'chat', worktreePath: '/repo/chat',
          name: 'Search agent', kind: 'agent', status: 'running' },
      ],
      sessions: [{
        id: 'coven-search', projectRoot: '/repo/coven-cave', cwd: '/repo/coven-cave',
        title: 'Search durable', harness: 'Coven', status: 'running',
        labels: ['source:psyche-build'],
      }],
      typeFilter: 'agents',
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelector('.session-result-summary')?.textContent)
      .toContain('2 sessions');
    expect(renderer.sessionListEl.querySelector('.session-result-reset')?.textContent)
      .toBe('Reset filter');
    renderer.sessionListEl.querySelector('.session-result-reset')?.click();
    expect(renderer.setSessionTypeFilter).toHaveBeenCalledWith('all');
  });

  it('keeps composer focus while the sidebar rerenders and restores tree focus by stable key', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche', name: 'PSYCHE-BUILD', root: '/repo/psyche-build',
        worktrees: [{
          path: '/repo/psyche-build', branch: 'main',
          is_main: true, dirty: false, missing: false,
        }],
      }],
      threads: [{
        id: 'shell', projectId: 'psyche', worktreePath: '/repo/psyche-build',
        name: 'Search worker', kind: 'shell', status: 'running',
      }],
    });

    renderer.render();
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    branch?.focus();
    renderer.render();
    expect(renderer.document.activeElement?.dataset.treeKey).toBe(branch?.dataset.treeKey);

    renderer.composerInputEl.focus();
    renderer.render();
    expect(renderer.document.activeElement).toBe(renderer.composerInputEl);
  });

  it('does not clear a valid persisted selection while composer search is open', () => {
    const renderer = createRenderer({
      selectedSessionKey: 'coven:daemon',
      sessions: [{
        id: 'daemon', projectRoot: '/alpha', title: 'Ship release', status: 'waiting',
        labels: ['source:psyche-build'],
      }],
      composerQuery: '? missing',
    });

    renderer.render();

    expect(renderer.settings.selectedSessionKey).toBe('coven:daemon');
    expect(renderer.saveSettings).not.toHaveBeenCalled();
  });

  it('clears a persisted selection after its underlying session disappears', () => {
    const renderer = createRenderer({ selectedSessionKey: 'coven:missing' });

    renderer.render();

    expect(renderer.settings.selectedSessionKey).toBe('');
    expect(renderer.saveSettings).toHaveBeenCalledOnce();
  });

  it('clears an invalid persisted selection even when another local thread is active', () => {
    const renderer = createRenderer({
      selectedSessionKey: 'coven:missing',
      activeThreadId: 'local',
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });

    renderer.render();

    expect(renderer.settings.selectedSessionKey).toBe('');
    expect(renderer.saveSettings).toHaveBeenCalledOnce();
  });

  it('defers Coven selection validation until discovery has completed', () => {
    const renderer = createRenderer({
      selectedSessionKey: 'coven:not-loaded-yet',
      phase: 'loading',
    });

    renderer.render();

    expect(renderer.settings.selectedSessionKey).toBe('coven:not-loaded-yet');
    expect(renderer.saveSettings).not.toHaveBeenCalled();
  });

  it('does not reveal an empty worktree when composer search matches its branch', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha', name: 'Alpha', root: '/alpha',
        worktrees: [
          { path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false },
          { path: '/alpha-feature', branch: 'feature', is_main: false, dirty: false, missing: false },
        ],
      }],
      threads: [{
        id: 'feature', projectId: 'alpha', name: 'Feature work',
        status: 'running', worktreePath: '/alpha-feature',
      }],
      composerQuery: '? main',
    });

    renderer.render();

    expect(renderer.sessionListEl.querySelectorAll('.session-worktree-group')).toHaveLength(1);
    expect(renderer.sessionListEl.querySelector('.session-branch-name')?.textContent)
      .toBe('feature');
    expect(renderer.sessionListEl.querySelector('.session-empty')).toBeNull();
  });

  it('keeps sidebar query wiring removed while retaining persisted type filters', () => {
    const rendererSource = extractFunctionSource(mainJs, 'renderSessionList');
    const setTypeFilterSource = extractFunctionSource(mainJs, 'setSessionTypeFilter');

    expect(indexHtml).not.toContain('id="session-search"');
    expect(mainJs).not.toContain('var sessionSearchEl');
    expect(mainJs).not.toContain('var sessionFilter');
    expect(mainJs).not.toContain('sessionSearchEl.addEventListener');
    expect(mainJs).not.toContain('if (event.key === "/")');
    expect(mainJs).not.toContain('if (e.key === "/")');
    expect(mainJs).toContain('var sessionTypeFilter = settings.sessionFilter;');
    expect(setTypeFilterSource).toContain('settings.sessionFilter = sessionTypeFilter');
    expect(rendererSource).toContain('var currentSearchQuery = "";');
    expect(rendererSource).toContain('query: currentSearchQuery');
    expect(rendererSource).toContain('filter: sessionTypeFilter');
    expect(rendererSource).not.toContain('sessionSearch');
  });

  it('uses sibling local controls and preserves activation, keyboard rename, close, and empty behavior', async () => {
    const renderer = createRenderer({
      activeProjectId: 'other',
      activeThreadId: 'local',
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });
    renderer.render();
    const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap');
    const localRow = renderer.sessionListEl.querySelectorAll('.session-row')[0];
    const close = wrapper?.querySelector('.session-close');
    expect(wrapper?.tagName).toBe('DIV');
    expect(localRow.tagName).toBe('DIV');
    expect(localRow.parentNode).toBe(wrapper);
    expect(close?.parentNode).toBe(localRow);
    expect(localRow.querySelector('.session-close')).toBe(close);
    expect(localRow.getAttribute('role')).toBe('treeitem');
    expect(localRow.getAttribute('aria-selected')).toBe('true');
    expect(localRow.getAttribute('aria-keyshortcuts')).toBe('Delete');
    expect(localRow.classList.contains('active')).toBe(true);
    expect(localRow.getAttribute('aria-current')).toBe('true');
    expect(close?.getAttribute('tabindex')).toBe('-1');
    await localRow.emit('click');
    expect(renderer.settings.selectedSessionKey).toContain('psyche:/alpha');
    expect(renderer.saveSettings).toHaveBeenCalled();
    expect(renderer.setActiveProject).toHaveBeenCalledWith('alpha');
    expect(renderer.focusThread).toHaveBeenCalledWith('local');

    renderer.setActiveProject.mockClear();
    renderer.activateProjectWorktree.mockClear();
    renderer.focusThread.mockClear();
    localRow.focus();
    const enterEvent = new FakeEvent(localRow, 'Enter');
    renderer.handleTreeKeydown(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(renderer.setActiveProject).not.toHaveBeenCalled();
    expect(renderer.activateProjectWorktree).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(renderer.focusThread).toHaveBeenCalledWith('local');
    });

    renderer.setActiveProject.mockClear();
    renderer.focusThread.mockClear();
    close?.focus();
    const closeKeyEvent = await localRow.emit('keydown', {
      target: close ?? undefined,
      key: 'Enter',
    });
    expect(closeKeyEvent.defaultPrevented).toBe(false);
    expect(renderer.setActiveProject).not.toHaveBeenCalled();
    expect(renderer.focusThread).not.toHaveBeenCalled();

    renderer.hideThread.mockClear();
    localRow.focus();
    const deleteEvent = await localRow.emit('keydown', { key: 'Delete' });
    expect(deleteEvent.defaultPrevented).toBe(true);
    expect(renderer.hideThread).not.toHaveBeenCalled();
    expect(renderer.closeThread).not.toHaveBeenCalled();
    expect(localRow.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
    expect(renderer.setActiveProject).not.toHaveBeenCalled();
    expect(renderer.focusThread).not.toHaveBeenCalled();

    renderer.hideThread.mockClear();
    const closeEvent = await close?.emit('click');
    expect(renderer.hideThread).not.toHaveBeenCalled();
    expect(renderer.closeThread).not.toHaveBeenCalled();
    expect(localRow.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
    expect(closeEvent?.propagationStopped).toBe(true);

    const title = localRow.querySelector('.session-title');
    await localRow.emit('dblclick', { target: title ?? localRow });
    expect(renderer.editLabelInline).toHaveBeenCalledWith(
      title,
      'sidebar',
      expect.objectContaining({ initial: 'Local' }),
    );
    renderer.editLabelInline.mockClear();
    const renameEvent = await localRow.emit('keydown', { key: 'F2' });
    expect(renameEvent.defaultPrevented).toBe(true);
    expect(renameEvent.propagationStopped).toBe(true);
    expect(renderer.editLabelInline).toHaveBeenCalledWith(
      title,
      'sidebar',
      expect.objectContaining({ initial: 'Local' }),
    );

    const empty = createRenderer();
    empty.render();
    expect(empty.sessionListEl.querySelector('.session-worktree-group')).toBeNull();
    expect(empty.sessionListEl.querySelector('.session-empty')?.textContent)
      .toBe('No sessions yet.');
  });

  it('activates focused Coven session treeitems only on Enter', async () => {
    const renderer = createRenderer({
      sessions: [{
        id: 'daemon',
        projectRoot: '/alpha',
        cwd: '/alpha',
        title: 'Daemon',
        status: 'waiting',
        labels: ['source:psyche-build'],
      }],
    });
    renderer.render();
    const row = renderer.sessionListEl.querySelector('.session-row');
    row?.focus();

    const space = new FakeEvent(row!, ' ');
    renderer.handleTreeKeydown(space);
    expect(space?.defaultPrevented).toBe(false);
    expect(renderer.openCovenSession).not.toHaveBeenCalled();

    const enter = new FakeEvent(row!, 'Enter');
    renderer.handleTreeKeydown(enter);
    await Promise.resolve();
    expect(enter?.defaultPrevented).toBe(true);
    expect(renderer.openCovenSession).toHaveBeenCalledOnce();
  });

  it('implements complete roving tree navigation without traversing embedded controls', async () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        selectedWorktreePath: '/alpha',
        worktrees: [{
          path: '/alpha',
          branch: 'main',
          is_main: true,
          dirty: false,
          missing: false,
          collapsed: false,
        }],
      }],
      activeProjectId: 'alpha',
      activeThreadId: 'first',
      threads: [
        {
          id: 'first', projectId: 'alpha', worktreePath: '/alpha',
          name: 'First', status: 'running',
        },
        {
          id: 'second', projectId: 'alpha', worktreePath: '/alpha',
          name: 'Second', status: 'running',
        },
      ],
    });
    renderer.render();

    const rows = renderer.sessionListEl.querySelectorAll('.session-row');
    const first = rows.find((row) => row.dataset.threadId === 'first');
    const second = rows.find((row) => row.dataset.threadId === 'second');
    const firstClose = first?.parentNode?.querySelector('.session-close');
    const project = renderer.sessionListEl.querySelector('.session-project');
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(firstClose).toBeDefined();

    project?.focus();
    renderer.handleTreeKeydown(new FakeEvent(project!, 'End'));
    expect(renderer.document.activeElement).toBe(second);
    renderer.handleTreeKeydown(new FakeEvent(second!, 'Home'));
    expect(renderer.document.activeElement).toBe(project);
    renderer.handleTreeKeydown(new FakeEvent(project!, 'ArrowDown'));
    expect(renderer.document.activeElement).toBe(branch);
    renderer.handleTreeKeydown(new FakeEvent(branch!, 'ArrowDown'));
    expect(renderer.document.activeElement).toBe(first);
    renderer.handleTreeKeydown(new FakeEvent(first!, 'ArrowUp'));
    expect(renderer.document.activeElement).toBe(branch);

    renderer.handleTreeKeydown(new FakeEvent(branch!, 'ArrowRight'));
    expect(renderer.document.activeElement).toBe(first);
    renderer.handleTreeKeydown(new FakeEvent(first!, 'ArrowLeft'));
    expect(renderer.document.activeElement).toBe(branch);
    renderer.handleTreeKeydown(new FakeEvent(branch!, 'ArrowLeft'));
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);
    const collapsedBranch = renderer.sessionListEl.querySelector('.session-branch');
    renderer.handleTreeKeydown(new FakeEvent(collapsedBranch!, 'ArrowRight'));
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(false);

    firstClose?.focus();
    const closeEvent = new FakeEvent(firstClose!, 'ArrowDown');
    renderer.handleTreeKeydown(closeEvent);
    expect(renderer.document.activeElement).toBe(firstClose);
    expect(closeEvent.defaultPrevented).toBe(false);

    const currentProject = renderer.sessionListEl.querySelector('.session-project');
    const currentBranch = renderer.sessionListEl.querySelector('.session-branch');
    currentProject?.focus();
    const space = new FakeEvent(currentProject!, ' ');
    renderer.handleTreeKeydown(space);
    expect(space.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].collapsed).toBe(true);
    renderer.handleTreeKeydown(new FakeEvent(
      renderer.sessionListEl.querySelector('.session-project')!,
      ' ',
    ));
    expect(renderer.state.projects[0].collapsed).toBe(false);

    const expandedBranch = renderer.sessionListEl.querySelector('.session-branch');
    expandedBranch?.focus();
    const enter = new FakeEvent(expandedBranch!, 'Enter');
    renderer.handleTreeKeydown(enter);
    await Promise.resolve();
    expect(enter.defaultPrevented).toBe(true);
    expect(renderer.activateProjectWorktree).toHaveBeenCalled();
  });

  it('marks rows that hold a pane-tree leaf while keeping close guarded', async () => {
    const renderer = createRenderer({
      activeThreadId: 'local',
      canvasThreadIds: ['local'],
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });
    renderer.render();

    const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap');
    const row = wrapper?.querySelector('.session-row');
    const close = wrapper?.querySelector('.session-close');
    expect(row?.querySelector('.session-oncanvas')).not.toBeNull();
    expect(close?.title).toBe('Stop and close Local');

    await close?.emit('click');
    expect(renderer.hideThread).not.toHaveBeenCalled();
    expect(renderer.closeThread).not.toHaveBeenCalled();
    expect(row?.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
  });

  it('omits the canvas marker for rows with no pane on the canvas', () => {
    const renderer = createRenderer({
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });
    renderer.render();

    const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap');
    expect(wrapper?.querySelector('.session-row')?.querySelector('.session-oncanvas')).toBeNull();
    expect(wrapper?.querySelector('.session-close')?.title).toBe('Stop and close Local');
  });

  it('moves lane git state to the branch and keeps the row icon type-specific', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha', name: 'Alpha', root: '/alpha',
        worktrees: [{ path: '/alpha/wt', branch: 'feat/tiling', dirty: true }],
      }] as never,
      threads: [{
        id: 'local', projectId: 'alpha', name: 'Local', status: 'running',
        worktreePath: '/alpha/wt',
      }] as never,
    });
    renderer.render();

    expect(renderer.sessionListEl.querySelector('.session-type-icon')?.textContent).toBe('❯_');
    expect(renderer.sessionListEl.querySelector('.session-branch-head')?.textContent)
      .toContain('±');
    expect(renderer.sessionListEl.querySelector('.session-meta')?.textContent).toBe('ready');
  });

  it('uses pane glyphs for local web rows while keeping Coven rows agent-shaped', () => {
    const renderer = createRenderer({
      threads: [{
        id: 'web',
        projectId: 'alpha',
        name: 'Preview',
        kind: 'web',
        status: 'running',
        worktreePath: '/alpha',
      }],
      sessions: [{
        id: 'daemon',
        projectRoot: '/alpha',
        cwd: '/alpha',
        title: 'Daemon',
        status: 'running',
        labels: ['source:psyche-build'],
      }],
    });
    renderer.render();

    const rows = renderer.sessionListEl.querySelectorAll('.session-row');
    const web = rows.find((row) => row.dataset.threadId === 'web');
    const coven = rows.find((row) => row.dataset.sessionId === 'daemon');
    expect(web?.querySelector('.session-type-icon')?.textContent).toBe('◍');
    expect(coven?.querySelector('.session-type-icon')?.textContent).toBe('✳');
  });

  it('does not mark a clean branch as dirty', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha', name: 'Alpha', root: '/alpha',
        worktrees: [{ path: '/alpha/wt', branch: 'main', dirty: false }],
      }] as never,
      threads: [{
        id: 'local', projectId: 'alpha', name: 'Local', status: 'running',
        worktreePath: '/alpha/wt',
      }] as never,
    });
    renderer.render();

    expect(renderer.sessionListEl.querySelector('.session-type-icon')?.textContent).toBe('❯_');
    expect(renderer.sessionListEl.querySelector('.session-branch-head')?.textContent)
      .not.toContain('±');
  });

  it('renders no set swatches for a pane that belongs to no focus set', () => {
    const renderer = createRenderer({
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });
    renderer.render();

    expect(renderer.sessionListEl.querySelector('.session-row')?.innerHTML ?? '')
      .not.toContain('session-set-swatch');
  });
});
