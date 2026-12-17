import { describe, expect, it, vi } from 'vitest';
import {
  styles,
  PsycheSessions,
  FakeEvent,
  createRenderer,
  createSessionContextMenuHarness,
  textOf,
  descendants,
  covenRows,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  it('renders project, branch, category, and unified session rows with counts', () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: false,
        selectedWorktreePath: '/repo/psyche-wt',
        worktrees: [{
          path: '/repo/psyche-wt',
          branch: 'feat/web-pane-attention',
          is_main: false,
          collapsed: false,
          dirty: true,
          missing: false,
        }],
      }],
      threads: [
        {
          id: 'shell-7', projectId: 'psyche', worktreePath: '/repo/psyche-wt',
          name: 'shell 7', kind: 'shell', status: 'running', lastOutputAt: 1,
        },
        {
          id: 'shell-8-api', projectId: 'psyche', worktreePath: '/repo/psyche-wt',
          name: 'shell 8', kind: 'shell', status: 'running',
          launch: { command: 'pnpm', args: ['dev'] }, lastOutputAt: 9_999,
        },
        {
          id: 'shell-8-tests', projectId: 'psyche', worktreePath: '/repo/psyche-wt',
          name: 'shell 8', kind: 'shell', status: 'running',
          launch: { command: 'vitest', args: ['--watch'] }, lastOutputAt: 1,
        },
        {
          id: 'shell-9', projectId: 'psyche', worktreePath: '/repo/psyche-wt',
          name: 'shell 9', kind: 'shell', status: 'running', needsAttention: true,
        },
        {
          id: 'shell-10', projectId: 'psyche', worktreePath: '/repo/psyche-wt',
          name: 'shell 10', kind: 'shell', status: 'running', lastOutputAt: 9_999,
        },
      ],
      activeProjectId: 'psyche',
      activeThreadId: 'shell-10',
    });

    renderer.render();

    expect(renderer.sessionListEl.getAttribute('role')).toBe('tree');
    expect(renderer.sessionListEl.querySelector('.session-project-head')?.textContent)
      .toContain('PSYCHE-BUILD');
    expect(renderer.sessionListEl.querySelector('.session-project-head')?.textContent)
      .toContain('5');
    const projectHead = renderer.sessionListEl.querySelector('.session-project-head');
    const projectGroup = renderer.sessionListEl.querySelector('.session-project');
    const automaticAccentIds = new Set(PsycheSessions.PROJECT_ACCENTS.map(
      (accent: { id: string }) => accent.id,
    ));
    expect(projectGroup?.classList.contains('is-current')).toBe(true);
    expect(projectGroup?.dataset.projectAppearance).toBe('automatic');
    expect(automaticAccentIds.has(projectGroup?.dataset.projectAccent ?? '')).toBe(true);
    expect(projectHead?.style.getPropertyValue('--project-accent-rgb')).toBe(
      PsycheSessions.PROJECT_ACCENTS.find(
        (accent: { id: string; rgb: string }) => accent.id === projectGroup?.dataset.projectAccent,
      )?.rgb,
    );
    expect(projectHead?.textContent).not.toContain('CURRENT');
    expect(renderer.sessionListEl.querySelector('.session-current-badge')).toBeNull();
    expect(renderer.sessionListEl.querySelector('.session-project-glyph')).toBeNull();
    expect(renderer.sessionListEl.querySelector('.session-branch-head')?.textContent)
      .toContain('feat/web-pane-attention');
    expect(renderer.sessionListEl.querySelector('.session-category-label')?.textContent)
      .toContain('Shells');
    expect(renderer.sessionListEl.querySelector('.session-category-label')?.textContent)
      .toContain('5');
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-title'))).toEqual([
      'shell 10',
      'shell 9',
      'shell 8 · pnpm dev',
      'shell 7',
      'shell 8 · vitest --watch',
    ]);
    expect(renderer.sessionListEl.querySelector('.is-selected')?.textContent)
      .toContain('shell 10');

    const project = renderer.sessionListEl.querySelector('.session-project');
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    const session = renderer.sessionListEl.querySelector('.session-row');
    expect(project?.getAttribute('role')).toBe('treeitem');
    expect(project?.getAttribute('aria-level')).toBe('1');
    expect(project?.getAttribute('aria-expanded')).toBe('true');
    expect(project?.getAttribute('aria-label')).toContain('5 sessions');
    expect(branch?.getAttribute('role')).toBe('treeitem');
    expect(branch?.getAttribute('aria-level')).toBe('2');
    expect(branch?.getAttribute('aria-expanded')).toBe('true');
    expect(branch?.getAttribute('aria-label')).toContain('5 sessions');
    expect(session?.getAttribute('role')).toBe('treeitem');
    expect(session?.getAttribute('aria-level')).toBe('3');
    expect(session?.getAttribute('aria-current')).toBe('true');
    expect(renderer.sessionListEl.querySelectorAll('.session-status-label').map(
      (label) => label.textContent,
    )).toEqual(['ACTIVE', 'REPLY', 'ACTIVE', 'IDLE', 'IDLE']);
    expect(renderer.sessionListEl.querySelector('.session-status')?.getAttribute('aria-label'))
      .toContain('process is alive');
    expect(renderer.sessionListEl.querySelector('.session-project-children')?.getAttribute('role'))
      .toBe('group');
    expect(renderer.sessionListEl.querySelector('.session-branch-children')?.getAttribute('role'))
      .toBe('group');
    expect(renderer.sessionListEl.querySelector('.session-category')?.getAttribute('role'))
      .toBe('none');
    const treeItems = renderer.sessionListEl.querySelectorAll('[data-tree-item]');
    expect(treeItems.filter((item) => item.getAttribute('tabindex') === '0')).toHaveLength(1);
    expect(session?.getAttribute('tabindex')).toBe('0');
    expect(renderer.sessionListEl.querySelector('.session-project-head')?.dataset.tooltip)
      .toBe('/repo/psyche-build');
    expect(renderer.document.created.flatMap((element) => element.innerHtmlAssignments))
      .toEqual([]);
  });

  it('renders customized project appearance datasets, accent, and glyph', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: false,
        selectedWorktreePath: '/repo/psyche-build',
        worktrees: [{
          path: '/repo/psyche-build',
          branch: 'main',
          is_main: true,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      projectAppearances: {
        '/repo/psyche-build': { accent: 'violet', glyph: 'spark' },
      },
      threads: [{
        id: 'shell',
        projectId: 'psyche',
        worktreePath: '/repo/psyche-build',
        name: 'shell',
        kind: 'shell',
        status: 'running',
      }],
      activeProjectId: 'psyche',
    });

    renderer.render();

    const projectGroup = renderer.sessionListEl.querySelector('.session-project');
    const projectHead = renderer.sessionListEl.querySelector('.session-project-head');
    const glyph = renderer.sessionListEl.querySelector('.session-project-glyph');

    expect(projectGroup?.dataset.projectAccent).toBe('violet');
    expect(projectGroup?.dataset.projectAppearance).toBe('custom');
    expect(projectHead?.style.getPropertyValue('--project-accent-rgb')).toBe('145 111 235');
    expect(glyph?.textContent).toBe('✦');
    expect(glyph?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps project header accent styles on slash-alpha rgb syntax', () => {
    const projectHeaderStyles = styles.match(
      /\/\* -------- Project header appearance bands --------[\s\S]*?\.session-project-head \.session-project-count \{[\s\S]*?\n\}/,
    )?.[0] ?? '';

    expect(projectHeaderStyles).toContain(
      'rgb(var(--project-accent-rgb) / var(--project-band-border-alpha, 0.16))',
    );
    expect(projectHeaderStyles.match(/rgb\(var\(--project-accent-rgb\)\s*\/\s*/g) ?? [])
      .toHaveLength(10);
    expect(projectHeaderStyles).not.toContain('rgba(var(--project-accent-rgb),');
  });

  it('renders projects and surfaces deferred appearance load failures', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        collapsed: false,
        selectedWorktreePath: '/alpha',
        worktrees: [{
          path: '/alpha',
          branch: 'main',
          is_main: true,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell',
        projectId: 'alpha',
        worktreePath: '/alpha',
        name: 'shell',
        kind: 'shell',
        status: 'running',
      }],
      activeProjectId: 'alpha',
      localStorageReadError: new Error('storage unavailable'),
    });

    renderer.render();

    const projectGroup = renderer.sessionListEl.querySelector('.session-project');
    const projectHead = renderer.sessionListEl.querySelector('.session-project-head');

    expect(projectGroup).not.toBeNull();
    expect(projectGroup?.dataset.projectAppearance).toBe('automatic');
    expect(projectHead?.textContent).toContain('Alpha');
    expect(renderer.projectAppearances()).toEqual({});
    expect(renderer.statusAlertEl.textContent).toBe(
      'project appearance load failed: Error: storage unavailable',
    );
    expect(renderer.toastEl.textContent).toBe(
      'project appearance load failed: Error: storage unavailable',
    );
    expect(renderer.toastEl.classList.contains('is-visible')).toBe(true);
    expect(renderer.toastEl.getAttribute('aria-hidden')).toBe('true');
    expect(renderer.toastTimeouts).toEqual([6000]);
    expect([
      renderer.statusAlertEl,
      renderer.toastEl,
    ].filter((element) => element.getAttribute('aria-hidden') !== 'true'))
      .toEqual([renderer.statusAlertEl]);
    expect(renderer.setStatus).not.toHaveBeenCalled();
  });

  it('preserves in-memory project appearances and rerenders after save failures', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        collapsed: false,
        selectedWorktreePath: '/alpha',
        worktrees: [{
          path: '/alpha',
          branch: 'main',
          is_main: true,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell',
        projectId: 'alpha',
        worktreePath: '/alpha',
        name: 'shell',
        kind: 'shell',
        status: 'running',
      }],
      localStorageWriteError: new Error('disk full'),
    });

    renderer.render();
    const project = renderer.sessionListEl.querySelector('.session-project');
    project?.focus();

    expect(renderer.applyProjectAppearance(renderer.state.projects[0], { accent: 'violet' })).toBe(true);

    const rerenderedProject = renderer.sessionListEl.querySelector('.session-project');
    const rerenderedHead = renderer.sessionListEl.querySelector('.session-project-head');

    expect(renderer.statusAlertEl.textContent).toBe(
      'project appearance save failed: Error: disk full',
    );
    expect(renderer.toastEl.textContent).toBe(
      'project appearance save failed: Error: disk full',
    );
    expect(renderer.toastEl.classList.contains('is-visible')).toBe(true);
    expect(renderer.toastEl.getAttribute('aria-hidden')).toBe('true');
    expect(renderer.toastTimeouts).toEqual([6000]);
    expect([
      renderer.statusAlertEl,
      renderer.toastEl,
    ].filter((element) => element.getAttribute('aria-hidden') !== 'true'))
      .toEqual([renderer.statusAlertEl]);
    expect(renderer.setStatus).not.toHaveBeenCalled();
    expect(renderer.projectAppearances()).toEqual({
      '/alpha': { accent: 'violet' },
    });
    expect(rerenderedProject?.dataset.projectAccent).toBe('violet');
    expect(rerenderedHead?.style.getPropertyValue('--project-accent-rgb')).toBe('145 111 235');
    expect(renderer.document.activeElement).toBe(rerenderedProject);
  });

  it('opens a project header context menu with appearance and close actions anchored to the treeitem', async () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: false,
        selectedWorktreePath: '/repo/psyche-build',
        worktrees: [{
          path: '/repo/psyche-build',
          branch: 'main',
          is_main: true,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell',
        projectId: 'psyche',
        worktreePath: '/repo/psyche-build',
        name: 'shell',
        kind: 'shell',
        status: 'running',
      }],
    });

    renderer.render();
    const projectHead = renderer.sessionListEl.querySelector('.session-project-head');
    const projectTreeitem = renderer.sessionListEl.querySelector('.session-project');
    const sessionTreeitem = renderer.sessionListEl.querySelector('.session-row');

    sessionTreeitem?.focus();
    renderer.handleTreeKeydown(new FakeEvent(sessionTreeitem!, 'a'));
    expect(renderer.sessionTreeFocusKey()).toBe(sessionTreeitem?.dataset.treeKey);

    await projectHead?.emit('contextmenu', {
      target: projectHead ?? undefined,
      clientX: 160,
      clientY: 48,
    });

    expect(projectTreeitem?.dataset.projectId).toBe('psyche');
    expect(renderer.openSessionContextMenu).toHaveBeenCalledTimes(1);
    const [, actions, anchor] = renderer.openSessionContextMenu.mock.calls[0];
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatchObject({ label: 'Customize appearance' });
    expect(actions[1]).toMatchObject({ label: 'Close project', danger: true });
    expect(anchor).toBe(projectTreeitem);
    expect(renderer.sessionTreeFocusKey()).toBe(projectTreeitem?.dataset.treeKey);

    actions[0].run();
    expect(renderer.openProjectAppearancePopover).toHaveBeenCalledWith(
      renderer.state.projects[0],
      projectTreeitem,
    );
    await actions[1].run();
    expect(renderer.removeProject).toHaveBeenCalledOnce();
    expect(renderer.removeProject).toHaveBeenCalledWith('psyche');
  });

  it('renders daemon-backed Coven sessions inside Agents with Coven metadata', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'coven-cave',
        name: 'COVEN-CAVE',
        root: '/repo/coven-cave',
        collapsed: false,
        selectedWorktreePath: '/repo/coven-cave',
        worktrees: [{
          path: '/repo/coven-cave', branch: 'main',
          is_main: true,
          collapsed: false, dirty: false, missing: false,
        }],
      }],
      sessions: [{
        id: 'coven-1', projectRoot: '/repo/coven-cave',
        cwd: '/repo/coven-cave', title: 'Agent Coven',
        harness: 'codex', status: 'running',
        labels: ['source:psyche-build'],
      }],
    });

    renderer.render();

    expect(renderer.sessionListEl.querySelector('.session-category-label')?.textContent)
      .toContain('Agents');
    expect(renderer.sessionListEl.querySelector('.session-title')?.textContent)
      .toBe('Agent Coven');
    expect(renderer.sessionListEl.querySelector('.session-meta')?.textContent)
      .toContain('Coven');
    expect(renderer.sessionListEl.querySelector('.session-meta')?.textContent)
      .toContain('codex');
    expect(renderer.sessionListEl.querySelector('.session-status')?.textContent)
      .toContain('BUSY');
    // The session above renders, but as a unified row: the point of this
    // assertion is that the retired bespoke builder produced nothing, so it
    // deliberately queries the legacy class rather than covenRows().
    expect(renderer.sessionListEl.querySelectorAll('.session-coven-row')).toHaveLength(0);
    expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
  });

  it('renders a structurally owned project, branch, category, and session tree', () => {
    const renderer = createRenderer({
      threads: [{
        id: 'local',
        projectId: 'alpha',
        name: 'Local',
        kind: 'shell',
        status: 'running',
        worktreePath: '/alpha',
      }],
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

    const projectItems = renderer.sessionListEl.children.filter(
      (child) => child.getAttribute('role') === 'treeitem',
    );
    expect(projectItems).toHaveLength(1);
    expect(projectItems[0].dataset.treeItem).toBe('project');

    const projectGroups = projectItems[0].children.filter(
      (child) => child.getAttribute('role') === 'group',
    );
    expect(projectGroups).toHaveLength(1);
    const branchItems = projectGroups[0].children.filter(
      (child) => child.getAttribute('role') === 'treeitem',
    );
    expect(branchItems).toHaveLength(1);
    expect(branchItems[0].dataset.treeItem).toBe('branch');

    const branchGroups = branchItems[0].children.filter(
      (child) => child.getAttribute('role') === 'group',
    );
    expect(branchGroups).toHaveLength(1);
    expect(branchGroups[0].children.length).toBeGreaterThan(0);
    expect(branchGroups[0].children.every(
      (child) => child.getAttribute('role') === 'none'
        && child.classList.contains('session-category'),
    )).toBe(true);

    const sessionItems = descendants(branchGroups[0]).filter(
      (child) => child.getAttribute('role') === 'treeitem',
    );
    expect(sessionItems).toHaveLength(2);
    expect(sessionItems.every(
      (item) => item.dataset.treeItem === 'session'
        && item.getAttribute('aria-level') === '3'
        && item.tagName !== 'BUTTON',
    )).toBe(true);

    const localSession = sessionItems.find((item) => item.dataset.threadId === 'local');
    const close = localSession?.querySelector('.session-close');
    expect(close?.tagName).toBe('BUTTON');
    expect(close?.parentNode).toBe(localSession);
    expect(branchGroups[0].children).not.toContain(close);
  });

  it('persists project and branch disclosure state', async () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: false,
        selectedWorktreePath: '/repo/psyche-wt',
        worktrees: [{
          path: '/repo/psyche-wt',
          branch: 'feat/tree',
          is_main: false,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell', projectId: 'psyche', worktreePath: '/repo/psyche-wt',
        name: 'shell', kind: 'shell', status: 'running',
      }],
    });

    renderer.render();
    const disclosures = renderer.sessionListEl.querySelectorAll('.session-disclosure');
    await disclosures[1].emit('click');
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);
    expect(renderer.sessionListEl.querySelector('.session-branch')?.getAttribute('aria-expanded'))
      .toBe('false');

    await renderer.sessionListEl.querySelector('.session-disclosure')?.emit('click');
    expect(renderer.state.projects[0].collapsed).toBe(true);
    expect(renderer.sessionListEl.querySelector('.session-project')?.getAttribute('aria-expanded'))
      .toBe('false');
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledTimes(2);
  });

  it('activates focused project treeitems on Enter and toggles them on Space', async () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: false,
        selectedWorktreePath: '/repo/psyche-wt',
        worktrees: [{
          path: '/repo/psyche-wt',
          branch: 'feat/tree',
          is_main: false,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell',
        projectId: 'psyche',
        worktreePath: '/repo/psyche-wt',
        name: 'shell',
        kind: 'shell',
        status: 'running',
      }],
    });

    renderer.render();
    const project = renderer.sessionListEl.querySelector('.session-project');
    expect(project).not.toBeNull();

    project?.focus();
    const enter = new FakeEvent(project!, 'Enter');
    renderer.handleTreeKeydown(enter);
    await Promise.resolve();
    const currentProject = renderer.sessionListEl.querySelector('.session-project');
    currentProject?.focus();
    const space = new FakeEvent(currentProject!, ' ');
    renderer.handleTreeKeydown(space);

    expect(enter?.defaultPrevented).toBe(true);
    expect(space?.defaultPrevented).toBe(true);
    expect(renderer.clearFocusSet).toHaveBeenCalledOnce();
    expect(renderer.setActiveProject).toHaveBeenCalledOnce();
    expect(renderer.setActiveProject).toHaveBeenCalledWith('psyche');
    expect(renderer.state.projects[0].collapsed).toBe(true);
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledOnce();
  });

  it('opens focused project treeitem context menus from keyboard shortcuts', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: false,
        selectedWorktreePath: '/repo/psyche-build',
        worktrees: [{
          path: '/repo/psyche-build',
          branch: 'main',
          is_main: true,
          collapsed: false,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell',
        projectId: 'psyche',
        worktreePath: '/repo/psyche-build',
        name: 'shell',
        kind: 'shell',
        status: 'running',
      }],
    });

    renderer.render();
    const project = renderer.sessionListEl.querySelector('.session-project');
    expect(project).not.toBeNull();

    project?.focus();
    const contextMenu = new FakeEvent(project!, 'ContextMenu');
    renderer.handleTreeKeydown(contextMenu);

    expect(contextMenu.defaultPrevented).toBe(true);
    expect(contextMenu.propagationStopped).toBe(true);
    expect(renderer.openSessionContextMenu).toHaveBeenCalledTimes(1);
    expect(renderer.openSessionContextMenu.mock.calls[0][2]).toBe(project);
    expect(renderer.openSessionContextMenu.mock.calls[0][1]).toHaveLength(2);
    expect(renderer.openSessionContextMenu.mock.calls[0][1][0]).toMatchObject({
      label: 'Customize appearance',
    });
    expect(renderer.openSessionContextMenu.mock.calls[0][1][1]).toMatchObject({
      label: 'Close project',
      danger: true,
    });

    renderer.openSessionContextMenu.mockClear();
    const shiftF10 = new FakeEvent(project!, 'F10', { shiftKey: true });
    renderer.handleTreeKeydown(shiftF10);

    expect(shiftF10.defaultPrevented).toBe(true);
    expect(shiftF10.propagationStopped).toBe(true);
    expect(renderer.openSessionContextMenu).toHaveBeenCalledTimes(1);
    expect(renderer.openSessionContextMenu.mock.calls[0][2]).toBe(project);
    expect(renderer.openSessionContextMenu.mock.calls[0][1]).toHaveLength(2);
    expect(renderer.openSessionContextMenu.mock.calls[0][1][0]).toMatchObject({
      label: 'Customize appearance',
    });
    expect(renderer.openSessionContextMenu.mock.calls[0][1][1]).toMatchObject({
      label: 'Close project',
      danger: true,
    });
  });

  it('restores the project treeitem when a keyboard-opened context menu closes', () => {
    const harness = createSessionContextMenuHarness();

    harness.project.focus();
    const contextMenu = new FakeEvent(harness.project, 'ContextMenu');
    harness.handleTreeKeydown(contextMenu);

    expect(contextMenu.defaultPrevented).toBe(true);
    expect(contextMenu.propagationStopped).toBe(true);
    expect(harness.sessionTreeFocusKey()).toBe(harness.project.dataset.treeKey);

    const menu = harness.sessionContextMenu();
    const firstItem = menu?.querySelector('button');
    expect(firstItem).not.toBeNull();
    expect(harness.document.activeElement).toBe(firstItem);

    harness.closeSessionContextMenu();

    expect(harness.document.activeElement).toBe(harness.project);
    expect(harness.project.focused).toBe(true);
  });
});
