import { describe, expect, it } from 'vitest';
import {
  mainJs,
  type Project,
  createRenderer,
  textOf,
  covenRows,
  localRows,
  projectNamesWithRows,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  const ownedWorktreeSession = {
    id: 'owned-worktree-session',
    projectRoot: '/repo/.worktrees/task',
    title: 'Owned worktree session',
    status: 'running',
    labels: ['source:psyche-build'],
  };
  const parentProject: Project = {
    id: 'parent',
    name: 'Parent',
    root: '/repo',
    worktrees: [{
      path: '/repo/.worktrees/task',
      branch: 'task',
      is_main: false,
      dirty: false,
      missing: false,
    }],
  };
  const taskProject: Project = {
    id: 'task',
    name: 'Task',
    root: '/repo/.worktrees/task',
    worktrees: [{
      path: '/repo/.worktrees/task',
      branch: 'task',
      is_main: true,
      dirty: false,
      missing: false,
    }],
  };

  it('renders local and daemon sessions as unified agent rows with distinct identities', () => {
    const renderer = createRenderer({
      threads: [{
        id: 'attached',
        projectId: 'alpha',
        name: 'Attached locally',
        status: 'running',
        kind: 'coven-attach',
        launch: { launchKind: 'coven-attach', covenSessionId: 'remote' },
        worktreePath: '/alpha',
      }],
      sessions: [{
        id: 'remote',
        projectRoot: '/alpha',
        title: 'Durable session',
        status: 'waiting',
        labels: ['source:psyche-build'],
      }],
    });

    renderer.render();
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-category-name')))
      .toEqual(['Agents']);
    const rows = renderer.sessionListEl.querySelectorAll('.session-row');
    expect(rows.map((row) => row.dataset.threadId ?? row.dataset.sessionId))
      .toEqual(['remote', 'attached']);
    expect(rows[0].title).toContain('Focus attachment');
    expect(rows[0].querySelector('.session-status-label')?.textContent).toBe('REPLY');
  });

  it('renders only the one Psyche-owned active Coven row among noisy same-project records', () => {
    const renderer = createRenderer({
      threads: [
        { id: 'local-agent', projectId: 'alpha', name: 'Local agent', status: 'running' },
        {
          id: 'local-shell', projectId: 'alpha', name: 'Local shell', status: 'running',
          kind: 'shell',
        },
      ],
      sessions: [
        ...['completed', 'failed', 'killed', 'orphaned', 'archived'].map((status) => ({
          id: `inactive-${status}`, projectRoot: '/alpha', status,
          labels: ['source:psyche-build'],
        })),
        { id: 'foreign', projectRoot: '/alpha', status: 'running', labels: ['source:foreign'] },
        { id: 'unlabeled', projectRoot: '/alpha', status: 'waiting' },
        {
          id: 'visible', projectRoot: '/alpha', title: 'Visible Coven session', status: 'running',
          labels: ['source:psyche-build'],
        },
      ],
    });

    renderer.render();

    expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
    expect(covenRows(renderer.sessionListEl)[0]?.dataset.sessionId)
      .toBe('visible');
    expect(localRows(renderer.sessionListEl).map((row) => row.dataset.threadId))
      .toEqual(['local-agent', 'local-shell']);
  });

  it('deduplicates the project root from its hydrated main worktree', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha', name: 'Alpha', root: '/alpha',
        worktrees: [{
          path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false,
        }],
      }],
      sessions: [{
        id: 'remote', projectRoot: '/alpha', status: 'waiting', labels: ['source:psyche-build'],
      }],
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelectorAll('.session-row')
      .filter((row) => Boolean(row.dataset.sessionId))).toHaveLength(1);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-attention-badge')))
      .toEqual(['!1', '!1']);
    expect(renderer.sessionListEl.querySelector('.session-status-label')?.textContent)
      .toBe('REPLY');
  });

  it.each([
    [parentProject, taskProject],
    [taskProject, parentProject],
  ])('assigns an overlapping worktree session to its exact saved project regardless of project order',
    (...projects) => {
      const renderer = createRenderer({ projects, sessions: [ownedWorktreeSession] });

      renderer.render();

      expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
      expect(covenRows(renderer.sessionListEl)[0]?.dataset.sessionId)
        .toBe('owned-worktree-session');
      expect(projectNamesWithRows(renderer.sessionListEl))
        .toEqual(['Task']);
    });

  it('keeps a worktree session under its parent when only the parent project is saved', () => {
    const renderer = createRenderer({
      projects: [parentProject],
      sessions: [ownedWorktreeSession],
    });

    renderer.render();

    expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
    expect(covenRows(renderer.sessionListEl)[0]?.dataset.sessionId)
      .toBe('owned-worktree-session');
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Parent']);
  });

  it.each([
    [
      { ...ownedWorktreeSession, projectRoot: '/unowned' },
      ownedWorktreeSession,
    ],
    [
      ownedWorktreeSession,
      { ...ownedWorktreeSession, projectRoot: '/unowned' },
    ],
  ])('selects an owned occurrence when duplicate session IDs span discovery buckets',
    (...sessions) => {
      const renderer = createRenderer({ projects: [taskProject], sessions });

      renderer.render();

      expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
      expect(covenRows(renderer.sessionListEl)[0]?.dataset.sessionId)
        .toBe('owned-worktree-session');
      expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
        .toEqual(['Task']);
    });

  it.each([
    [
      { ...ownedWorktreeSession, projectRoot: '/verylong' },
      { ...ownedWorktreeSession, projectRoot: '/a/b' },
    ],
    [
      { ...ownedWorktreeSession, projectRoot: '/a/b' },
      { ...ownedWorktreeSession, projectRoot: '/verylong' },
    ],
  ])('selects the deeper exact-root owner for duplicate session IDs regardless of bucket order',
    (...sessions) => {
      const renderer = createRenderer({
        projects: [
          { id: 'long', name: 'Long', root: '/verylong' },
          { id: 'deep', name: 'Deep', root: '/a/b' },
        ],
        sessions,
      });

      renderer.render();

      expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
      expect(projectNamesWithRows(renderer.sessionListEl))
        .toEqual(['Deep']);
    });

  it.each(['missing', 'prunable', 'bare'] as const)(
    'does not assign a session to a parent through a %s worktree',
    (flag) => {
      const renderer = createRenderer({
        projects: [{
          ...parentProject,
          worktrees: [{ ...parentProject.worktrees![0], [flag]: true }],
        }],
        sessions: [ownedWorktreeSession],
      });

      renderer.render();

      expect(covenRows(renderer.sessionListEl)).toHaveLength(0);
      expect(renderer.sessionListEl.querySelectorAll('.session-group-head')).toHaveLength(0);
      expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
        .toEqual([]);
      expect(renderer.state.projects.map((project) => project.id)).toEqual(['parent']);
    },
  );

  it.each([
    { id: 'empty-root', name: 'Empty root', root: '' },
    { id: 'missing-root', name: 'Missing root' } as Project,
  ])('does not assign a listed worktree to a project without a usable root', (project) => {
    const renderer = createRenderer({
      projects: [{ ...project, worktrees: parentProject.worktrees }],
      sessions: [ownedWorktreeSession],
    });

    renderer.render();

    expect(covenRows(renderer.sessionListEl)).toHaveLength(0);
    expect(renderer.sessionListEl.querySelectorAll('.session-group-head')).toHaveLength(0);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual([]);
    expect(renderer.state.projects.map((candidate) => candidate.id)).toEqual([project.id]);
  });

  it('keeps exact-root ownership even when the matching project worktree is flagged', () => {
    const renderer = createRenderer({
      projects: [{
        ...taskProject,
        worktrees: [{ ...taskProject.worktrees![0], missing: true, prunable: true, bare: true }],
      }],
      sessions: [ownedWorktreeSession],
    });

    renderer.render();

    expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Task']);
  });

  it('uses path-component depth when same-rank parents list one worktree', () => {
    const renderer = createRenderer({
      projects: [
        { ...parentProject, id: 'long', name: 'Long', root: '/verylong' },
        { ...parentProject, id: 'deep', name: 'Deep', root: '/a/b' },
      ],
      sessions: [ownedWorktreeSession],
    });

    renderer.render();

    expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
    expect(projectNamesWithRows(renderer.sessionListEl))
      .toEqual(['Deep']);
  });

  it.each([
    [
      { ...parentProject, id: 'shallow', name: 'Shallow' },
      {
        ...parentProject,
        id: 'deep',
        name: 'Deep',
        root: '/repo/nested',
      },
      'Deep',
    ],
    [
      { ...parentProject, id: 'z-parent', name: 'Lexical Z', root: '/same/a' },
      { ...parentProject, id: 'a-parent', name: 'Lexical A', root: '/same/b' },
      'Lexical A',
    ],
  ])('breaks same-rank ownership ties deterministically', (first, second, expectedOwner) => {
    [
      [first, second],
      [second, first],
    ].forEach((projects) => {
      const renderer = createRenderer({ projects, sessions: [ownedWorktreeSession] });

      renderer.render();

      expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
      expect(projectNamesWithRows(renderer.sessionListEl))
        .toEqual([expectedOwner]);
    });
  });

  it('labels unattached daemon rows and opens their distinct Coven identity', async () => {
    const renderer = createRenderer({
      sessions: [{
        id: 'remote', projectRoot: '/alpha', title: 'Durable session', status: 'running',
        labels: ['source:psyche-build'],
      }],
    });

    renderer.render();
    const row = renderer.sessionListEl.querySelectorAll('.session-row')
      .find((candidate) => candidate.dataset.sessionId === 'remote');
    expect(row?.title).toContain('Attach');
    await row?.emit('click');
    expect(renderer.settings.selectedSessionKey).toBe('coven:remote');
    expect(renderer.saveSettings).toHaveBeenCalled();
    expect(renderer.openCovenSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'alpha' }),
      expect.objectContaining({ id: 'remote' }),
    );
    expect(mainJs).not.toContain('function createCovenSessionRow(');
  });

  it('keeps stale rows visible with one discovery status line', () => {
    const renderer = createRenderer({
      sessions: [{
        id: 'remote', projectRoot: '/alpha', title: 'Remote', status: 'running',
        labels: ['source:psyche-build'],
      }],
      phase: 'unavailable',
      message: 'Daemon offline',
      stale: true,
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelectorAll('.session-row')
      .some((row) => row.dataset.sessionId === 'remote')).toBe(true);
    expect(renderer.sessionListEl.querySelectorAll('.session-inline-state')).toHaveLength(1);
    expect(renderer.sessionListEl.querySelector('.session-inline-state')?.textContent)
      .toContain('Daemon offline');
    expect(renderer.sessionListEl.querySelector('.session-inline-state')?.className)
      .toContain('coven-tone-warn');
  });
});
