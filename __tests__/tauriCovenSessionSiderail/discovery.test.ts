import { describe, expect, it } from 'vitest';
import { FakeElement, createRenderer, textOf, covenRows, localRows } from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  it('renders one global loading state across empty projects while omitting empty projects', () => {
    const renderer = createRenderer({
      projects: [
        { id: 'alpha', name: 'Alpha', root: '/alpha' },
        { id: 'beta', name: 'Beta', root: '/beta' },
      ],
      phase: 'loading',
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelectorAll('.session-inline-state')).toHaveLength(1);
    expect(renderer.sessionListEl.querySelector('.session-inline-state')?.textContent)
      .toBe('Loading Coven sessions');
    expect(renderer.sessionListEl.querySelectorAll('.session-group')).toHaveLength(0);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual([]);
    expect(renderer.sessionListEl.querySelectorAll('.session-row')).toHaveLength(0);
    expect(renderer.sessionListEl.querySelector('.session-empty')).toBeNull();
  });

  it('drops exited threads from the rail while keeping failed ones visible', () => {
    const renderer = createRenderer({
      projects: [{ id: 'alpha', name: 'Alpha', root: '/alpha' }],
      threads: [
        { id: 'live', projectId: 'alpha', name: 'Still running', status: 'running' },
        { id: 'starting', projectId: 'alpha', name: 'Booting', status: 'starting' },
        { id: 'crashed', projectId: 'alpha', name: 'Crashed', status: 'failed' },
        { id: 'done', projectId: 'alpha', name: 'Finished', status: 'exited' },
      ],
    });

    renderer.render();

    expect(renderer.sessionListEl.querySelectorAll('.session-row').map((row) => row.dataset.threadId))
      .toEqual(['starting', 'live', 'crashed']);
    expect(renderer.sessionListEl.textContent).not.toContain('Finished');
  });

  it('omits a truly empty project while preserving state.projects', () => {
    const renderer = createRenderer({
      projects: [
        { id: 'alpha', name: 'Alpha', root: '/alpha' },
        { id: 'beta', name: 'Beta', root: '/beta' },
      ],
      threads: [
        { id: 'done', projectId: 'alpha', name: 'Finished', status: 'exited' },
        { id: 'beta-live', projectId: 'beta', name: 'Visible Beta', status: 'running' },
      ],
    });

    renderer.render();

    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Beta']);
    expect(renderer.sessionListEl.querySelector('.session-group')?.dataset.projectId).toBe('beta');
    expect(renderer.sessionListEl.querySelector('.session-row')?.dataset.threadId)
      .toBe('beta-live');
    expect(renderer.state.projects.map((project) => project.id)).toEqual(['alpha', 'beta']);
  });

  it('groups local threads by pane kind, in input order, while omitting empty projects', () => {
    const renderer = createRenderer({
      projects: [
        { id: 'alpha', name: 'Alpha', root: '/alpha' },
        { id: 'beta', name: 'Beta', root: '/beta' },
      ],
      threads: [
        { id: 'local', projectId: 'alpha', name: 'Local plan', status: 'running' },
        {
          id: 'attached', projectId: 'alpha', name: 'Existing attachment', status: 'running',
          kind: 'coven-attach',
          launch: { launchKind: 'coven-attach', covenSessionId: 'alpha-daemon' },
        },
      ],
    });

    renderer.render();

    const groups = renderer.sessionListEl.querySelectorAll('.session-group');
    expect(groups).toHaveLength(1);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Alpha']);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-category-name')))
      .toEqual(['Agents', 'Shells']);
    const populated = groups.find((group) => group.querySelector('.session-row'));
    expect(populated?.querySelectorAll('.session-row').map((row) => row.dataset.threadId))
      .toEqual(['attached', 'local']);
  });

  it('keeps a hidden running project rendered without a session row and shows the empty message', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        worktrees: [
          { path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false },
        ],
      }],
      threads: [{
        id: 'hidden-alpha',
        projectId: 'alpha',
        name: 'Hidden Alpha',
        status: 'running',
        hidden: true,
        worktreePath: '/alpha',
      }],
    });

    renderer.render();

    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Alpha']);
    expect(renderer.sessionListEl.querySelector('.session-row')).toBeNull();
    expect(renderer.sessionListEl.querySelector('.session-empty')?.textContent)
      .toBe('No sessions yet.');
  });

  it('keeps a project with an assigned Coven session rendered with one Coven row', () => {
    const renderer = createRenderer({
      projects: [{ id: 'alpha', name: 'Alpha', root: '/alpha' }],
      sessions: [{
        id: 'daemon-alpha',
        projectRoot: '/alpha',
        title: 'Daemon Alpha',
        status: 'waiting',
        labels: ['source:psyche-build'],
      }],
    });

    renderer.render();

    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Alpha']);
    expect(covenRows(renderer.sessionListEl)).toHaveLength(1);
    expect(covenRows(renderer.sessionListEl)[0].dataset.sessionId).toBe('daemon-alpha');
  });

  it('keeps a running shell project rendered when the agents filter hides its only row', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        worktrees: [
          { path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false },
        ],
      }],
      threads: [{
        id: 'shell',
        projectId: 'alpha',
        name: 'Shell task',
        status: 'running',
        kind: 'shell',
        worktreePath: '/alpha',
      }],
      typeFilter: 'agents',
    });

    renderer.render();

    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Alpha']);
    expect(localRows(renderer.sessionListEl)).toHaveLength(0);
    expect(renderer.sessionListEl.querySelector('.session-empty')?.textContent)
      .toBe('No sessions match the agents filter.');
  });

  it('renders one global error across empty projects while omitting empty projects', () => {
    const renderer = createRenderer({
      projects: [
        { id: 'alpha', name: 'Alpha', root: '/alpha' },
        { id: 'beta', name: 'Beta', root: '/beta' },
      ],
      phase: 'error',
      message: 'Discovery failed',
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelectorAll('.session-inline-state')).toHaveLength(1);
    expect(renderer.sessionListEl.querySelector('.session-inline-state')?.textContent)
      .toBe('Discovery failed');
    expect(renderer.sessionListEl.querySelectorAll('.session-group')).toHaveLength(0);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual([]);
    expect(renderer.sessionListEl.querySelectorAll('.session-row')).toHaveLength(0);
    expect(renderer.sessionListEl.querySelector('.session-empty')).toBeNull();
  });

  it('treats idle discovery as silent and preserves the type-filter empty state', () => {
    const renderer = createRenderer({
      projects: [
        { id: 'alpha', name: 'Alpha', root: '/alpha' },
        { id: 'beta', name: 'Beta', root: '/beta' },
      ],
      phase: 'idle',
      typeFilter: 'attention',
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelector('.session-inline-state')).toBeNull();
    expect(renderer.sessionListEl.querySelector('.session-empty')?.textContent)
      .toBe('No sessions match the attention filter.');
  });

  it('hides selected empty worktrees while preserving populated worktree ownership and attention', () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha', name: 'Alpha', root: '/alpha', selectedWorktreePath: '/alpha',
        worktrees: [
          { path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false },
          { path: '/alpha-feature', branch: 'feature', is_main: false, dirty: false, missing: false },
        ],
      }],
      threads: [{
        id: 'local-feature', projectId: 'alpha', name: 'Local feature',
        status: 'running', worktreePath: '/alpha-feature', needsAttention: true,
      }],
      sessions: [{
        id: 'daemon-feature', projectRoot: '/alpha-feature', title: 'Daemon feature', status: 'waiting',
        labels: ['source:psyche-build'],
      }],
    });

    renderer.render();
    const worktrees = renderer.sessionListEl.querySelectorAll('.session-branch');
    expect(worktrees).toHaveLength(1);
    expect(worktrees[0].querySelectorAll('.session-row')
      .find((row) => row.dataset.threadId === 'local-feature')).toBeDefined();
    const badges = renderer.sessionListEl.querySelectorAll('.session-attention-badge');
    expect(textOf(badges)).toEqual(['!2', '!2']);
    expect(renderer.sessionListEl.querySelector('.session-project-count')?.getAttribute('aria-label'))
      .toBe('2 sessions, 2 need attention');
    expect(renderer.sessionListEl.querySelector('.session-branch-count')?.getAttribute('aria-label'))
      .toBe('2 sessions, 2 need attention');
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-status-label')))
      .toEqual(['REPLY', 'REPLY']);
  });

  it('keeps a project header when its only worktree session is hidden', () => {
    const renderer = createRenderer({
      projects: [
        {
          id: 'alpha', name: 'Alpha', root: '/alpha',
          worktrees: [
            { path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false },
          ],
        },
        {
          id: 'beta', name: 'Beta', root: '/beta',
          worktrees: [
            { path: '/beta', branch: 'main', is_main: true, dirty: false, missing: false },
          ],
        },
      ],
      threads: [
        {
          id: 'hidden-alpha', projectId: 'alpha', name: 'Hidden Alpha',
          status: 'running', worktreePath: '/alpha', hidden: true,
        },
        {
          id: 'visible-beta', projectId: 'beta', name: 'Visible Beta',
          status: 'running', worktreePath: '/beta',
        },
      ],
    });

    renderer.render();

    const groups = renderer.sessionListEl.querySelectorAll('.session-group');
    expect(groups).toHaveLength(2);
    expect(textOf(renderer.sessionListEl.querySelectorAll('.session-project-name')))
      .toEqual(['Alpha', 'Beta']);
    expect(renderer.sessionListEl.textContent).not.toContain('Hidden Alpha');
    expect(renderer.sessionListEl.querySelectorAll('.session-worktree-group')).toHaveLength(1);
    expect(renderer.sessionListEl.querySelector('.session-row')?.dataset.threadId)
      .toBe('visible-beta');
  });

  it('keeps unresolved sessions visible because their fallback group is populated', async () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha', name: 'Alpha', root: '/alpha',
        worktrees: [
          { path: '/alpha', branch: 'main', is_main: true, dirty: false, missing: false },
        ],
      }],
      threads: [{
        id: 'orphan', projectId: 'alpha', name: 'Orphan session',
        status: 'running', worktreePath: '/removed/worktree',
      }],
    });

    renderer.render();

    const branch = renderer.sessionListEl.querySelector('.session-worktree-group');
    const head = renderer.sessionListEl.querySelector('.session-worktree-head');
    const disclosure = head?.children[0];
    const row = renderer.sessionListEl.querySelector('.session-row');

    expect(renderer.sessionListEl.querySelectorAll('.session-worktree-group')).toHaveLength(1);
    expect(branch?.getAttribute('aria-disabled')).toBeNull();
    expect(branch?.getAttribute('aria-label')).toContain('sessions with no available worktree');
    expect(head?.title).toBe('Sessions with no available worktree');
    expect(head?.dataset.tooltip).toBe('Sessions with no available worktree');
    expect(disclosure?.getAttribute('aria-disabled')).toBe('true');
    expect(disclosure?.title).toBe('Sessions with no available worktree');
    expect((disclosure as FakeElement | undefined)?.disabled).toBe(true);
    expect(row?.dataset.threadId).toBe('orphan');

    await row?.emit('click');
    expect(renderer.focusThread).toHaveBeenCalledWith('orphan');
  });

  it('keeps missing worktrees activatable only through their session descendants', async () => {
    const renderer = createRenderer({
      projects: [{
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        selectedWorktreePath: '/alpha',
        worktrees: [{
          path: '/alpha/missing',
          branch: 'feat/orphaned',
          is_main: false,
          dirty: false,
          missing: true,
        }],
      }],
      threads: [{
        id: 'missing-session',
        projectId: 'alpha',
        name: 'Missing session',
        status: 'running',
        worktreePath: '/alpha/missing',
      }],
    });

    renderer.render();

    const branch = renderer.sessionListEl.querySelector('.session-worktree-group');
    const head = renderer.sessionListEl.querySelector('.session-worktree-head');
    const disclosure = head?.children[0];
    const row = renderer.sessionListEl.querySelector('.session-row');

    expect(branch?.getAttribute('aria-disabled')).toBeNull();
    expect(branch?.getAttribute('aria-label')).toContain('worktree is missing');
    expect(head?.title).toBe('/alpha/missing — worktree is missing');
    expect(disclosure?.getAttribute('aria-disabled')).toBe('true');
    expect((disclosure as FakeElement | undefined)?.disabled).toBe(true);

    await branch?.emit('click', { target: head ?? undefined });
    expect(renderer.activateProjectWorktree).not.toHaveBeenCalled();

    await row?.emit('click');
    expect(renderer.focusThread).toHaveBeenCalledWith('missing-session');
  });

  it('leaves local and daemon sidebar rows unchanged while composer search owns matching', () => {
    const renderer = createRenderer({
      threads: [{ id: 'local', projectId: 'alpha', name: 'Review locally', status: 'running' }],
      sessions: [{
        id: 'daemon', projectRoot: '/alpha', title: 'Ship release', status: 'waiting',
        labels: ['source:psyche-build'],
      }],
      composerQuery: '? ship',
    });

    renderer.render();
    expect(renderer.sessionListEl.querySelectorAll('.session-row').map((row) =>
      row.dataset.sessionId ?? row.dataset.threadId)).toEqual(['daemon', 'local']);

    renderer.composerInputEl.value = '? review';
    renderer.render();
    expect(renderer.sessionListEl.querySelectorAll('.session-row').map((row) =>
      row.dataset.sessionId ?? row.dataset.threadId)).toEqual(['daemon', 'local']);
  });
});
