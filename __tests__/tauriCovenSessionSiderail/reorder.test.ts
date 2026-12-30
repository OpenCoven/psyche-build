import { describe, expect, it } from 'vitest';
import { type LocalThread, type Project, FakeEvent, createRenderer } from './fixtures.js';

const thread = (id: string, values: Partial<LocalThread> = {}): LocalThread => ({
  id, projectId: 'alpha', name: id, status: 'running', worktreePath: '/alpha', ...values,
});
const owned = (id: string) => ({
  id, projectRoot: '/alpha', title: id, status: 'running', labels: ['source:psyche-build'],
});

function railWith(options: Parameters<typeof createRenderer>[0] = {}) {
  const project: Project = { id: 'alpha', name: 'Alpha', root: '/alpha' };
  const renderer = createRenderer({
    projects: [project],
    threads: [thread('a'), thread('b'), thread('c')],
    activeProjectId: 'alpha',
    ...options,
  });
  const rows = () => renderer.sessionListEl.querySelectorAll('.session-row');
  return {
    renderer,
    project: renderer.state.projects[0],
    rows,
    keys: () => rows().map((row) => row.dataset.treeKey),
    row: (key: string) => rows().find((row) => row.dataset.treeKey === key)!,
  };
}

describe('session order in the rail', () => {
  it('puts a new session at the top, saves the order and then stops saving', () => {
    const { renderer, project, keys } = railWith();
    renderer.render();
    expect(keys()).toEqual(['psyche:c', 'psyche:b', 'psyche:a']);
    expect(project.sessionOrder).toEqual(['psyche:c', 'psyche:b', 'psyche:a']);
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledOnce();

    renderer.render();
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledOnce();

    renderer.state.threads.push(thread('d'));
    renderer.render();
    expect(keys()).toEqual(['psyche:d', 'psyche:c', 'psyche:b', 'psyche:a']);
  });

  it('keeps rows where they are when one is selected, waiting or hidden and shown again', () => {
    const { renderer, keys } = railWith();
    renderer.render();
    renderer.state.activeThreadId = 'a';
    renderer.state.threads[1].needsAttention = true;
    renderer.render();
    expect(keys()).toEqual(['psyche:c', 'psyche:b', 'psyche:a']);

    renderer.state.threads[1].hidden = true;
    renderer.render();
    expect(keys()).toEqual(['psyche:c', 'psyche:a']);
    renderer.state.threads[1].hidden = false;
    renderer.render();
    expect(keys()).toEqual(['psyche:c', 'psyche:b', 'psyche:a']);
  });

  it('neither saves nor forgets places while the workspace is being restored', () => {
    const { renderer, project } = railWith({ threads: [thread('a'), thread('b')] });
    project.sessionOrder = ['psyche:later', 'psyche:a'];
    renderer.state.workspaceRestorePending = true;
    renderer.render();
    expect(project.sessionOrder).toEqual(['psyche:b', 'psyche:later', 'psyche:a']);
    expect(renderer.saveWorkspaceSoon).not.toHaveBeenCalled();
  });

  it('keeps the place of a Coven session until discovery has answered', () => {
    const { renderer, project, keys } = railWith({ threads: [thread('a')], phase: 'loading' });
    project.sessionOrder = ['coven:run', 'psyche:a'];
    renderer.render();
    expect(project.sessionOrder).toEqual(['coven:run', 'psyche:a']);

    const ready = railWith({ threads: [thread('a')], sessions: [owned('run')] });
    ready.project.sessionOrder = ['coven:run', 'psyche:a'];
    ready.renderer.render();
    expect(ready.keys()).toEqual(['coven:run', 'psyche:a']);
    expect(keys()).toEqual(['psyche:a']);
  });

  it('hands a press on a row to the drag, but not one on its close button', async () => {
    const { renderer, row } = railWith();
    renderer.render();
    await row('psyche:b').emit('pointerdown');
    expect(renderer.reorderPress).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), { projectId: 'alpha', key: 'psyche:b' },
    );
    await row('psyche:b').emit('pointerdown', {
      target: row('psyche:b').querySelector('.session-close')!,
    });
    expect(renderer.reorderPress).toHaveBeenCalledOnce();
  });

  it('moves, saves and redraws a dropped row', () => {
    const { renderer, project, keys } = railWith();
    renderer.render();
    renderer.saveWorkspaceSoon.mockClear();
    renderer.moveSessionRow('alpha', 'psyche:a', 'psyche:c', false);
    expect(keys()).toEqual(['psyche:a', 'psyche:c', 'psyche:b']);
    expect(project.sessionOrder).toEqual(keys());
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledOnce();
    renderer.moveSessionRow('alpha', 'psyche:a', 'psyche:c', false);
    expect(renderer.saveWorkspaceSoon).toHaveBeenCalledOnce();
  });

  it('moves the focused row with Option and the arrow keys, past hidden sessions, and keeps focus', () => {
    const { renderer, row, keys } = railWith();
    renderer.render();
    renderer.state.threads[1].hidden = true;
    renderer.render();
    const press = (key: string) => {
      const event = new FakeEvent(renderer.document.activeElement!, key, { altKey: true });
      renderer.handleTreeKeydown(event);
      return event;
    };
    row('psyche:a').focus();

    expect(press('ArrowUp').defaultPrevented).toBe(true);
    expect(keys()).toEqual(['psyche:a', 'psyche:c']);
    expect(renderer.document.activeElement?.dataset.treeKey).toBe('psyche:a');

    press('ArrowUp');
    expect(keys()).toEqual(['psyche:a', 'psyche:c']);
    press('ArrowDown');
    expect(keys()).toEqual(['psyche:c', 'psyche:a']);
    expect(row('psyche:a').getAttribute('aria-posinset')).toBe('2');
    expect(row('psyche:a').getAttribute('aria-setsize')).toBe('2');
  });

  it('does not move a row into another project from the keyboard', () => {
    const { renderer, row, keys } = railWith({
      projects: [
        { id: 'alpha', name: 'Alpha', root: '/alpha' },
        { id: 'beta', name: 'Beta', root: '/beta' },
      ],
      threads: [thread('a'), thread('z', { projectId: 'beta', worktreePath: '/beta' })],
    });
    renderer.render();
    row('psyche:a').focus();
    renderer.handleTreeKeydown(new FakeEvent(row('psyche:a'), 'ArrowDown', { altKey: true }));
    expect(keys()).toEqual(['psyche:a', 'psyche:z']);
  });
});
