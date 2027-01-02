import { describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../utils/deferred.js';
import { compileFunction, functionSource } from '../tauriPhysicalPanes/fixtures.js';
import { type LocalThread, type Project, FakeElement, createRenderer } from './fixtures.js';

const running = (id: string, values: Partial<LocalThread> = {}): LocalThread => ({
  id, projectId: 'alpha', name: id, status: 'running', worktreePath: '/alpha', ...values,
});

/** The real createThread, drawing on the real rail. */
function workspace(options: { projects?: Project[]; threads?: LocalThread[] } = {}) {
  const renderer = createRenderer({
    projects: options.projects ?? [{ id: 'alpha', name: 'Alpha', root: '/alpha' }],
    threads: options.threads ?? [running('old')],
    activeProjectId: 'alpha',
    activeThreadId: options.threads ? null : 'old',
  });
  const native = createDeferred<unknown>();
  const showStatusError = vi.fn();
  const project = renderer.state.projects[0];
  let ids = 0;
  const createThread = compileFunction<(options: object) => Promise<LocalThread | null>>(
    functionSource('createThread'),
    {
      state: renderer.state,
      makeThreadId: () => `new-${(ids += 1)}`,
      activeProject: () => project,
      activeWorkspaceRoot: () => project.root,
      preparePanePlacement: () => ({ key: 'layout', value: {} }),
      commitPanePlacement: () => undefined,
      createNativeSessionForThread: () => native.promise,
      setStatus: renderer.setStatus,
      showStatusError,
      renderSessionList: () => renderer.render(),
      refreshSidebar: () => renderer.render(),
      refreshTabs: () => undefined,
      mountTerminal: () => undefined,
      focusThread: (id: string) => { renderer.state.activeThreadId = id; renderer.render(); },
      requestAnimationFrame: () => 0,
      isLiveThread: () => true,
    },
  );
  const rows = () => renderer.sessionListEl.querySelectorAll('.session-row');
  return {
    renderer, project, native, rows, showStatusError,
    create: () => createThread({ project, name: 'session 2', launchKind: 'shell', command: 'zsh' }),
    keys: () => rows().map((row) => row.dataset.treeKey),
    selected: () => rows()
      .filter((row) => row.getAttribute('aria-selected') === 'true')
      .map((row) => row.dataset.treeKey),
  };
}

describe('a new session in the rail', () => {
  it('is listed and selected before its tmux session exists', async () => {
    const { renderer, native, create, keys, selected, rows } = workspace();
    renderer.render();
    const creating = create();

    expect(keys()).toEqual(['psyche:old', 'psyche:new-1']);
    expect(selected()).toEqual(['psyche:new-1']);
    expect(rows()[1].getAttribute('aria-busy')).toBe('true');
    expect(rows()[1].textContent).toContain('BUSY');
    // Nothing that saves the workspace or sends input may see it yet.
    expect(renderer.state.threads.map((thread) => thread.id)).toEqual(['old']);

    native.resolve(undefined);
    await expect(creating).resolves.toMatchObject({ id: 'new-1' });
    expect(keys()).toEqual(['psyche:old', 'psyche:new-1']);
    expect(selected()).toEqual(['psyche:new-1']);
    expect(rows()[1].getAttribute('aria-busy')).toBeNull();
    expect(renderer.state.startingThreads).toEqual([]);
  });

  it('is removed again, and the pane in use selected, when it cannot be created', async () => {
    const { renderer, native, create, keys, selected, showStatusError } = workspace();
    renderer.render();
    const creating = create();
    native.reject(new Error('tmux is missing'));
    await expect(creating).resolves.toBeNull();
    expect(keys()).toEqual(['psyche:old']);
    expect(selected()).toEqual(['psyche:old']);
    expect(showStatusError).toHaveBeenCalledWith(expect.stringContaining('tmux is missing'));
  });

  it('opens a folded project', () => {
    const { renderer, create, keys } = workspace({
      projects: [{ id: 'alpha', name: 'Alpha', root: '/alpha', collapsed: true }],
    });
    renderer.render();
    expect(keys()).toEqual([]);
    void create();
    expect(keys()).toEqual(['psyche:old', 'psyche:new-1']);
  });

  it('is listed in a project that had no sessions', () => {
    const { renderer, create, keys } = workspace({ threads: [] });
    renderer.render();
    void create();
    expect(keys()).toEqual(['psyche:new-1']);
  });

  it('cannot be opened, renamed or closed while it is starting', async () => {
    const { renderer, create, rows } = workspace();
    renderer.render();
    void create();
    for (const event of ['click', 'dblclick', 'contextmenu']) await rows()[1].emit(event);
    expect(rows()[1].querySelector('.session-close')).toBeNull();
    expect(renderer.focusThread).not.toHaveBeenCalled();
    expect(renderer.editLabelInline).not.toHaveBeenCalled();
    expect(renderer.openSessionContextMenu).not.toHaveBeenCalled();
  });

  it('takes a number no other starting session has', () => {
    const nextSessionName = compileFunction<(project: object) => string>(
      functionSource('nextSessionName'),
      {
        state: {
          threads: [running('a', { name: 'session 1' })],
          startingThreads: [running('b', { name: 'session 2' })],
        },
      },
    );
    expect(nextSessionName({ id: 'alpha' })).toBe('session 3');
  });

  it.each(['createBrowserPane', 'openOrFocusGitPane'])('opens a folded project from %s', (name) => {
    expect(functionSource(name)).toContain('project.collapsed = false;');
  });
});

describe('the selected row', () => {
  it('is never a session that is not on the canvas', () => {
    const renderer = createRenderer({
      threads: [running('a')],
      activeProjectId: 'alpha',
      activeThreadId: null,
      selectedSessionKey: 'psyche:a',
    });
    renderer.render();
    expect(renderer.sessionListEl.querySelector('.is-selected')).toBeNull();
  });

  function scrolling(count: number, virtualized = false) {
    const threads = Array.from({ length: count }, (_, index) => running(`s${index}`));
    const renderer = createRenderer({ threads, activeProjectId: 'alpha', activeThreadId: 's0' });
    renderer.state.projects[0].sessionOrder = threads.map((thread) => `psyche:${thread.id}`);
    const list = Object.assign(renderer.sessionListEl, { clientHeight: 440, scrollTop: 0 });
    list.setBoundingClientRect({ top: 0, height: 440 });
    // Lay the rows out the way the browser would, 44 px each.
    const measured = FakeElement.prototype.getBoundingClientRect;
    vi.spyOn(FakeElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: FakeElement) {
        if (!this.dataset.threadId) return measured.call(this);
        const top = Number(this.dataset.threadId.slice(1)) * 44 - list.scrollTop;
        return { left: 0, right: 0, width: 0, top, height: 44, bottom: top + 44 };
      },
    );
    if (virtualized) {
      (list as unknown as Record<string, unknown>).__psycheVirtualRuntime = {
        VIRTUAL_LIST_OVERSCAN: 2,
        shouldVirtualize: () => true,
        computeVirtualGroup: () => null,
        virtualizeItems: (items: Array<{ key: string }>, window: { scrollTop: number }) => {
          const start = Math.floor(window.scrollTop / 44);
          return { items: items.slice(start, start + 12).map((item) => ({ item, key: item.key })) };
        },
      };
    }
    return { renderer, list };
  }

  it('scrolls into view when the selection changes, and only then', () => {
    const { renderer, list } = scrolling(30);
    renderer.render();
    expect(list.scrollTop).toBe(0);
    renderer.state.activeThreadId = 's20';
    renderer.render();
    expect(list.scrollTop).toBe(21 * 44 - 440);

    // The user scrolls away; a status update must not pull the list back.
    list.scrollTop = 0;
    renderer.render();
    expect(list.scrollTop).toBe(0);
  });

  it('scrolls to a row the long list has not drawn', () => {
    const { renderer, list } = scrolling(300, true);
    renderer.render();
    renderer.state.activeThreadId = 's250';
    renderer.render();
    expect(list.scrollTop).toBe(250 * 44);
    expect(list.querySelector('.is-selected')?.dataset.threadId).toBe('s250');
  });

  it('waits until the list is on screen', () => {
    const { renderer, list } = scrolling(30);
    renderer.render();
    list.clientHeight = 0;
    renderer.state.activeThreadId = 's20';
    renderer.render();
    expect(list.scrollTop).toBe(0);
    list.clientHeight = 440;
    renderer.render();
    expect(list.scrollTop).toBe(21 * 44 - 440);
  });
});
