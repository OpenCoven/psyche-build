import { describe, expect, it, vi } from 'vitest';
import { compileFunction, functionSource } from '../tauriPhysicalPanes/fixtures.js';
import { type LocalThread, FakeElement, createRenderer } from './fixtures.js';

const running = (id: string): LocalThread => ({
  id, projectId: 'alpha', name: id, status: 'running', worktreePath: '/alpha',
});

function rail() {
  const renderer = createRenderer({
    threads: [running('a'), running('b')],
    projects: [{ id: 'alpha', name: 'Alpha', root: '/alpha' }],
    activeProjectId: 'alpha',
    activeThreadId: 'a',
    realEdit: true,
  });
  renderer.render();
  const row = (id: string) => renderer.sessionListEl.querySelectorAll('.session-row')
    .find((candidate) => candidate.dataset.threadId === id)!;
  return { renderer, row, input: () => renderer.sessionListEl.querySelector('input') };
}

describe('renaming a session in the rail', () => {
  it.each(['a', 'b'])('opens on a double-click without opening the pane twice (%s)', async (id) => {
    const { renderer, row, input } = rail();
    await row(id).emit('click', { detail: 1 });
    await row(id).emit('click', { detail: 2 });
    await row(id).emit('dblclick', { detail: 2 });
    expect(renderer.focusThread).toHaveBeenCalledTimes(1);
    expect(input()?.value).toBe(id);
  });

  it('keeps the name being typed through a re-render, then saves it', async () => {
    const { renderer, row, input } = rail();
    await row('b').emit('dblclick');
    const field = input()!;
    field.value = 'Fix login';
    renderer.state.threads[0].status = 'exited';
    renderer.render();
    expect(input()).toBe(field);
    await field.emit('keydown', { key: 'Enter' });
    expect(renderer.renameThread).toHaveBeenCalledWith('b', 'Fix login');
    expect(row('b').textContent).toContain('Fix login');
  });

  it('returns focus to the row after a key, but not after a click elsewhere', async () => {
    const { renderer, row, input } = rail();
    await row('b').emit('dblclick');
    await input()!.emit('keydown', { key: 'Escape' });
    expect(renderer.document.activeElement).toBe(row('b'));

    await row('b').emit('dblclick');
    const field = input()!;
    field.value = 'Clicked away';
    renderer.document.activeElement = null;
    await field.emit('blur');
    expect(renderer.renameThread).toHaveBeenCalledWith('b', 'Clicked away');
    expect(renderer.document.activeElement).toBeNull();
  });

  it('does not scroll the list under a double-click', async () => {
    const { renderer, row } = rail();
    const list = Object.assign(renderer.sessionListEl, { clientHeight: 100, scrollTop: 0 });
    // The bottom of the clicked row is cut off.
    const rect = vi.spyOn(FakeElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: FakeElement) {
        const [top, bottom] = this === list ? [0, 100] : this.dataset.threadId === 'b' ? [80, 120] : [0, 0];
        return { left: 0, right: 0, width: 0, top, bottom, height: bottom - top };
      },
    );
    renderer.render();
    await row('b').emit('click', { detail: 1 });
    renderer.state.activeThreadId = 'b';
    renderer.render();
    expect(list.scrollTop).toBe(0);
    rect.mockRestore();
  });

  it('cuts a name to the length that can be saved', () => {
    const thread = { id: 'a', name: 'a' };
    const renameThread = compileFunction<(id: string, name: string) => boolean>(
      functionSource('renameThread'),
      {
        findThread: () => thread,
        syncThreadPaneMetadata: () => undefined,
        state: { activeThreadId: null },
      },
    );
    renameThread('a', 'n'.repeat(300));
    expect(thread.name).toHaveLength(256);
  });
});
