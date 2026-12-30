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

  it('collapses and expands a focused project with horizontal arrows', async () => {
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
    renderer.saveWorkspaceSoon.mockClear();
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
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledTimes(2);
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
    renderer.saveWorkspaceSoon.mockClear();
    const project = renderer.sessionListEl.querySelector('.session-project');
    const disclosures = renderer.sessionListEl.querySelectorAll('.session-disclosure');
    expect(renderer.composerInputEl.value).toBe('? matching');
    expect(project?.getAttribute('aria-expanded')).toBe('false');
    expect(renderer.sessionListEl.querySelector('.session-row')).toBeNull();
    expect(project?.getAttribute('aria-label')).not.toContain('temporarily expanded for search');
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0].getAttribute('aria-label')).toContain('Expand');
    expect(renderer.state.projects[0].collapsed).toBe(true);
    expect(renderer.state.projects[0].worktrees?.[0].collapsed).toBe(true);
    expect(renderer.saveWorkspaceSoon).not.toHaveBeenCalled();
  });

  it('ignores horizontal arrows from a descendant of the project treeitem', async () => {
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
    renderer.saveWorkspaceSoon.mockClear();
    const project = renderer.sessionListEl.querySelector('.session-project');
    const session = renderer.sessionListEl.querySelector('.session-row');
    expect(project).not.toBeNull();
    expect(session).not.toBeNull();

    session?.focus();
    const projectLeft = await project?.emit('keydown', {
      target: session ?? undefined,
      key: 'ArrowLeft',
    });
    expect(projectLeft?.defaultPrevented).toBe(false);
    expect(renderer.state.projects[0].collapsed).toBe(false);

    const right = await project?.emit('keydown', {
      target: session ?? undefined,
      key: 'ArrowRight',
    });
    expect(right?.defaultPrevented).toBe(false);
    expect(renderer.state.projects[0].collapsed).toBe(false);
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
