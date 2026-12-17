import { describe, expect, it } from 'vitest';
import {
  mainJs,
  styles,
  extractFunctionSource,
  FakeEvent,
  FakeElement,
  createRenderer,
  createSessionContextMenuHarness,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  it('restores focus when a keyboard-opened project close action returns false', async () => {
    let successHarness: ReturnType<typeof createSessionContextMenuHarness>;
    const failureHarness = createSessionContextMenuHarness({
      removeProject: () => Promise.resolve(false),
    });

    failureHarness.project.focus();
    failureHarness.handleTreeKeydown(new FakeEvent(failureHarness.project, 'ContextMenu'));

    const failureCloseButton = failureHarness.sessionContextMenu()?.querySelectorAll('button')[1];
    expect(failureCloseButton?.textContent).toBe('Close project');

    failureCloseButton?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(failureHarness.removeProject).toHaveBeenCalledOnce();
    expect(failureHarness.removeProject).toHaveBeenCalledWith('psyche');
    expect(failureHarness.document.activeElement).toBe(failureHarness.project);
    expect(failureHarness.project.focused).toBe(true);

    successHarness = createSessionContextMenuHarness({
      removeProject: () => {
        successHarness.sessionListEl.removeChild(successHarness.project);
        return Promise.resolve(true);
      },
    });

    successHarness.project.focus();
    successHarness.handleTreeKeydown(new FakeEvent(successHarness.project, 'ContextMenu'));

    const successCloseButton = successHarness.sessionContextMenu()?.querySelectorAll('button')[1];
    expect(successCloseButton?.textContent).toBe('Close project');

    successCloseButton?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(successHarness.removeProject).toHaveBeenCalledOnce();
    expect(successHarness.removeProject).toHaveBeenCalledWith('psyche');
    expect(successHarness.project.isConnected).toBe(false);
    expect(successHarness.document.activeElement).not.toBe(successHarness.project);
  });

  it('activates focused branch treeitems on Enter and toggles them on Space', async () => {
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
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    expect(branch).not.toBeNull();

    branch?.focus();
    const enter = new FakeEvent(branch!, 'Enter');
    renderer.handleTreeKeydown(enter);
    await Promise.resolve();
    expect(enter?.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(false);
    expect(renderer.setActiveProject).toHaveBeenCalledWith('psyche');
    expect(renderer.saveWorkspaceSoon).not.toHaveBeenCalled();

    branch?.focus();
    const space = new FakeEvent(branch!, ' ');
    renderer.handleTreeKeydown(space);
    expect(space?.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);
    expect(renderer.sessionListEl.querySelector('.session-branch')?.getAttribute('aria-expanded'))
      .toBe('false');
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledOnce();
  });

  it('activates branch heads by pointer while disclosures only toggle', async () => {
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
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    const head = renderer.sessionListEl.querySelector('.session-branch-head');
    const disclosure = renderer.sessionListEl.querySelectorAll('.session-disclosure')[1];

    await branch?.emit('click', { target: head ?? undefined });
    expect(renderer.activateProjectWorktree).toHaveBeenCalledWith(
      renderer.state.projects[0],
      '/repo/psyche-wt',
    );
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(false);

    renderer.activateProjectWorktree.mockClear();
    await disclosure.emit('click');
    expect(renderer.activateProjectWorktree).not.toHaveBeenCalled();
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);
  });

  it('collapses and expands focused project and branch treeitems with horizontal arrows', async () => {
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
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    branch?.focus();
    const branchLeft = new FakeEvent(branch!, 'ArrowLeft');
    renderer.handleTreeKeydown(branchLeft);
    expect(branchLeft?.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);

    renderer.sessionListEl.querySelector('.session-branch')?.focus();
    const rerenderedBranch = renderer.sessionListEl.querySelector('.session-branch');
    const branchRight = new FakeEvent(rerenderedBranch!, 'ArrowRight');
    renderer.handleTreeKeydown(branchRight);
    expect(branchRight?.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(false);

    const project = renderer.sessionListEl.querySelector('.session-project');
    project?.focus();
    const projectLeft = new FakeEvent(project!, 'ArrowLeft');
    renderer.handleTreeKeydown(projectLeft);
    expect(projectLeft?.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].collapsed).toBe(true);

    const rerenderedProject = renderer.sessionListEl.querySelector('.session-project');
    rerenderedProject?.focus();
    const projectRight = new FakeEvent(rerenderedProject!, 'ArrowRight');
    renderer.handleTreeKeydown(projectRight);
    expect(projectRight?.defaultPrevented).toBe(true);
    expect(renderer.state.projects[0].collapsed).toBe(false);
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledTimes(4);
  });

  it('keeps saved collapse state while composer search leaves the sidebar tree unchanged', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'psyche',
        name: 'PSYCHE-BUILD',
        root: '/repo/psyche-build',
        collapsed: true,
        selectedWorktreePath: '/repo/psyche-wt',
        worktrees: [{
          path: '/repo/psyche-wt',
          branch: 'feat/tree',
          is_main: false,
          collapsed: true,
          dirty: false,
          missing: false,
        }],
      }],
      threads: [{
        id: 'shell',
        projectId: 'psyche',
        worktreePath: '/repo/psyche-wt',
        name: 'matching shell',
        kind: 'shell',
        status: 'running',
      }],
      composerQuery: '? matching',
    });

    renderer.render();
    const project = renderer.sessionListEl.querySelector('.session-project');
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    const disclosures = renderer.sessionListEl.querySelectorAll('.session-disclosure');
    expect(renderer.composerInputEl.value).toBe('? matching');
    expect(project?.getAttribute('aria-expanded')).toBe('false');
    expect(branch).toBeNull();
    expect(project?.getAttribute('aria-label')).not.toContain('temporarily expanded for search');
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0].getAttribute('aria-label')).toContain('Expand');
    expect(renderer.state.projects[0].collapsed).toBe(true);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);
    expect(renderer.saveWorkspaceSoon).not.toHaveBeenCalled();
  });

  it('ignores descendant horizontal arrows on project and branch treeitems', async () => {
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
    const branch = renderer.sessionListEl.querySelector('.session-branch');
    const session = renderer.sessionListEl.querySelector('.session-row');
    const category = renderer.sessionListEl.querySelector('.session-category');
    expect(project).not.toBeNull();
    expect(branch).not.toBeNull();
    expect(session).not.toBeNull();
    expect(category).not.toBeNull();

    session?.focus();
    const projectLeft = await project?.emit('keydown', {
      target: session ?? undefined,
      key: 'ArrowLeft',
    });
    expect(projectLeft?.defaultPrevented).toBe(false);
    expect(renderer.state.projects[0].collapsed).toBe(false);

    const left = await branch?.emit('keydown', { target: session ?? undefined, key: 'ArrowLeft' });
    expect(left?.defaultPrevented).toBe(false);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(false);

    const right = await branch?.emit('keydown', {
      target: category ?? undefined,
      key: 'ArrowRight',
    });
    expect(right?.defaultPrevented).toBe(false);
    expect(renderer.state.projects[0].collapsed).toBe(false);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(false);
    expect(renderer.saveWorkspaceSoon).not.toHaveBeenCalled();
  });

  it('ships a non-modal project appearance popover contract with fixed presets', () => {
    const popoverSource = extractFunctionSource(mainJs, 'openProjectAppearancePopover');

    expect(mainJs).toContain('function closeProjectAppearancePopover(');
    expect(popoverSource).toContain('project-appearance-popover');
    expect(popoverSource).toContain('setAttribute("role", "dialog")');
    expect(popoverSource).toContain('project.name');
    expect(popoverSource).toContain('PsycheSessions.PROJECT_ACCENTS.forEach');
    expect(popoverSource).toContain('PsycheSessions.PROJECT_GLYPHS.forEach');
    expect(popoverSource).toContain('aria-pressed');
    expect(popoverSource).toContain('Reset to automatic');
    expect(popoverSource).toContain('No glyph');
    expect(popoverSource).not.toMatch(/type\s*=\s*["']color["']/);
    expect(styles).toContain('.project-appearance-popover {');
    expect(styles).toContain('.project-appearance-accent-grid {');
    expect(styles).toContain('.project-appearance-glyph-grid {');
    expect(styles).toContain('.project-appearance-choice[aria-pressed="true"]');
  });

  it('restores the project treeitem when rerender closes the project appearance popover', () => {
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

    const popover = new FakeElement('div', renderer.document);
    const choice = new FakeElement('button', renderer.document);
    popover.appendChild(choice);
    renderer.document.body.appendChild(popover);
    choice.focus();
    renderer.setProjectAppearancePopover(popover, project?.dataset.treeKey);

    renderer.render();

    const rerenderedProject = renderer.sessionListEl.querySelector('.session-project');
    expect(renderer.document.activeElement).toBe(rerenderedProject);
    expect(rerenderedProject?.dataset.treeKey).toBe(project?.dataset.treeKey);
  });
});
