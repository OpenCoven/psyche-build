import { describe, expect, it, vi } from 'vitest';
import {
  PsychePanes,
  type Project,
  type LocalThread,
  createRenderer,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  describe('focus sets', () => {
    const threads = [
      { id: 'local', projectId: 'alpha', name: 'Local', status: 'running', worktreePath: '/alpha' },
      { id: 'other', projectId: 'alpha', name: 'Other', status: 'running', worktreePath: '/alpha' },
    ] as never;
    // Sets are filed under the pane layout key, which paneLayoutKey builds as
    // projectId + NUL + worktreePath.
    const key = 'alpha\x00/alpha';
    const memberSet = {
      id: 'set-1', index: 2, name: 'Review', key, threadIds: ['local'],
    };

    it('marks membership with the set\'s coloured square and names it', () => {
      const renderer = createRenderer({ threads, focusSets: [memberSet] });
      renderer.render();

      const rows = renderer.sessionListEl.querySelectorAll('.session-row');
      const swatch = rows[0].querySelector('.session-set-swatch');
      expect(swatch?.dataset.set).toBe('2');
      // Colour is never the only carrier — the tooltip names the set.
      expect(swatch?.title).toBe('In Review');
      expect(rows[1].querySelector('.session-set-swatch')).toBeNull();
    });

    it('preserves fullscreen while scoping to a member\'s set from its row', async () => {
      const paneLayout = { maximizedLeafId: 'leaf-local' as string | null };
      const renderer = createRenderer({ threads, focusSets: [memberSet], paneLayout });
      renderer.render();

      await renderer.sessionListEl.querySelectorAll('.session-row')[0].emit('click');

      expect(renderer.applySetScopeForThread).toHaveBeenCalled();
      expect(paneLayout.maximizedLeafId).toBeNull();
      expect(renderer.focusThread).toHaveBeenCalledWith('local', {
        preserveFullscreenLeafId: 'leaf-local',
      });
    });

    async function expectTargetWorktreeFocusScope(activation: 'row' | 'context menu') {
      const project: Project = {
        id: 'alpha',
        name: 'Alpha',
        root: '/alpha',
        selectedWorktreePath: '/alpha/a',
        worktrees: [
          { path: '/alpha/a', branch: 'a', is_main: true, dirty: false, missing: false },
          { path: '/alpha/b', branch: 'b', is_main: false, dirty: false, missing: false },
        ],
      };
      const targetThread = {
        id: 'target', projectId: 'alpha', name: 'Target', status: 'running',
        worktreePath: '/alpha/b',
      };
      const layoutA = {
        root: PsychePanes.createLeaf('leaf-a', 'source-a'),
        focusedLeafId: 'leaf-a',
        maximizedLeafId: 'leaf-a' as string | null,
        activeSetId: 'set-a' as string | null,
        spanRoot: { stale: 'a' } as unknown,
        spanSignature: 'a',
      };
      const layoutB = {
        root: PsychePanes.insertBelow(
          PsychePanes.createLeaf('leaf-b-source', 'source-b'),
          'leaf-b-source',
          PsychePanes.createLeaf('leaf-b-target', targetThread.id),
          'split-b',
        ),
        focusedLeafId: 'leaf-b-source',
        maximizedLeafId: 'leaf-b-source' as string | null,
        activeSetId: null as string | null,
        spanRoot: { stale: 'b' } as unknown,
        spanSignature: 'b' as string | null,
      };
      const layouts = new Map([
        ['/alpha/a', layoutA],
        ['/alpha/b', layoutB],
      ]);
      const sourceSet = {
        id: 'set-a',
        index: 1,
        name: 'Source set',
        key: 'alpha\0/alpha/a',
        threadIds: ['source-a'],
      };
      const targetSet = {
        id: 'set-b',
        index: 2,
        name: 'Target set',
        key: 'alpha\0/alpha/b',
        threadIds: [targetThread.id],
      };
      const renderer = createRenderer({
        projects: [project],
        threads: [
          {
            id: 'source-a', projectId: 'alpha', name: 'Source A', status: 'running',
            worktreePath: '/alpha/a',
          },
          targetThread,
        ],
        activeProjectId: project.id,
        activeThreadId: 'source-a',
        focusSets: [sourceSet, targetSet],
        scopingSet: sourceSet,
        paneLayout: layoutB,
      });
      renderer.applySetScopeForThread.mockImplementation((thread?: LocalThread) => {
        if (!thread) return false;
        const activeLayout = layouts.get(project.selectedWorktreePath ?? '');
        const set = renderer.focusSets.find((candidate) =>
          candidate.key === `alpha\0${thread.worktreePath}` &&
          candidate.threadIds.includes(thread.id));
        if (!activeLayout || !set) return false;
        activeLayout.activeSetId = set.id;
        activeLayout.maximizedLeafId = null;
        activeLayout.spanRoot = null;
        activeLayout.spanSignature = null;
        return true;
      });
      renderer.focusThread.mockImplementation(async (id: string, focusOptions?: {
        preserveFullscreenLeafId?: string;
      }) => {
        const thread = renderer.state.threads.find((candidate) => candidate.id === id);
        if (!thread) return;
        project.selectedWorktreePath = thread.worktreePath;
        const layout = layouts.get(thread.worktreePath ?? '');
        const leaf = layout && PsychePanes.findLeafByThreadId(layout.root, id);
        if (!layout || !leaf) return;
        const maximizedLeafId = layout.maximizedLeafId ??
          focusOptions?.preserveFullscreenLeafId;
        if (maximizedLeafId) {
          layout.maximizedLeafId = PsychePanes.findLeafById(layout.root, maximizedLeafId)
            ? leaf.id
            : null;
        }
        layout.focusedLeafId = leaf.id;
        renderer.state.activeThreadId = id;
      });
      renderer.render();

      const targetRow = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((row) => row.dataset.threadId === targetThread.id);
      if (activation === 'row') {
        await targetRow?.emit('click');
      } else {
        await targetRow?.emit('contextmenu');
        const actions = renderer.openSessionContextMenu.mock.calls[0]?.[1] as Array<{
          label: string;
          run: () => unknown;
        }>;
        const focusAction = actions.find((action) => action.label === 'Focus');
        expect(focusAction).toBeDefined();
        await focusAction!.run();
      }

      expect(renderer.activateProjectWorktree).toHaveBeenCalledWith(
        project,
        '/alpha/b',
        { refreshStatus: false },
      );
      expect(layoutA).toMatchObject({
        focusedLeafId: 'leaf-a',
        maximizedLeafId: 'leaf-a',
        activeSetId: 'set-a',
        spanSignature: 'a',
      });
      expect(layoutA.spanRoot).toEqual({ stale: 'a' });
      expect(layoutB).toMatchObject({
        focusedLeafId: 'leaf-b-target',
        maximizedLeafId: 'leaf-b-target',
        activeSetId: targetSet.id,
      });
      expect(layoutB.spanRoot).toBeNull();
      expect(layoutB.spanSignature).toBeNull();
      const visibleRoot = PsychePanes.findLeafById(layoutB.root, layoutB.maximizedLeafId);
      expect(PsychePanes.leafIds(visibleRoot)).toEqual(['leaf-b-target']);
      expect(renderer.saveSettings).toHaveBeenCalledOnce();
    }

    it.each(['row', 'context menu'] as const)(
      'scopes fullscreen selection to the target worktree layout from the %s',
      expectTargetWorktreeFocusScope,
    );

    it.each([
      ['hidden', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads[0].hidden = true;
      }],
      ['closing', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads[0].closing = true;
      }],
      ['close-started', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads[0].closeStarted = true;
      }],
      ['removed', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads.splice(0, 1);
      }],
    ])('rejects a local row that becomes %s before activation', async (_state, stale) => {
      const paneLayout = { maximizedLeafId: 'leaf-local' as string | null };
      const renderer = createRenderer({
        threads: [{
          id: 'local', projectId: 'alpha', name: 'Local', status: 'running',
          worktreePath: '/alpha',
        }],
        activeProjectId: 'alpha',
        paneLayout,
        selectedSessionKey: 'coven:previous',
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row');
      const selectedSessionKey = renderer.settings.selectedSessionKey;
      renderer.saveSettings.mockClear();

      stale(renderer);
      await row?.emit('click');

      expect(renderer.settings.selectedSessionKey).toBe(selectedSessionKey);
      expect(renderer.saveSettings).not.toHaveBeenCalled();
      expect(renderer.setActiveProject).not.toHaveBeenCalled();
      expect(renderer.applySetScopeForThread).not.toHaveBeenCalled();
      expect(paneLayout.maximizedLeafId).toBe('leaf-local');
      expect(renderer.focusThread).not.toHaveBeenCalled();
    });

    it.each([
      ['hidden', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads[0].hidden = true;
      }],
      ['closing', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads[0].closing = true;
      }],
      ['close-started', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads[0].closeStarted = true;
      }],
      ['removed', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.state.threads.splice(0, 1);
      }],
      ['tearing-down', (renderer: ReturnType<typeof createRenderer>) => {
        renderer.browserPaneLifecycle(renderer.state.threads[0]).tearingDown = true;
      }],
    ])('rejects context-menu Focus when its target becomes %s', async (_state, stale) => {
      const paneLayout = { maximizedLeafId: 'leaf-web' as string | null };
      const renderer = createRenderer({
        threads: [{
          id: 'web', kind: 'web', projectId: 'alpha', name: 'Browser', status: 'running',
          worktreePath: '/alpha',
        }],
        activeProjectId: 'alpha',
        paneLayout,
        selectedSessionKey: 'coven:previous',
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row');
      await row?.emit('contextmenu');
      const actions = renderer.openSessionContextMenu.mock.calls[0]?.[1] as Array<{
        label: string;
        run: () => unknown;
      }>;
      const focusAction = actions.find((action) => action.label === 'Focus');
      const selectedSessionKey = renderer.settings.selectedSessionKey;
      renderer.saveSettings.mockClear();

      stale(renderer);
      expect(focusAction).toBeDefined();
      await focusAction!.run();

      expect(renderer.settings.selectedSessionKey).toBe(selectedSessionKey);
      expect(renderer.saveSettings).not.toHaveBeenCalled();
      expect(renderer.activateProjectWorktree).not.toHaveBeenCalled();
      expect(renderer.applySetScopeForThread).not.toHaveBeenCalled();
      expect(paneLayout.maximizedLeafId).toBe('leaf-web');
      expect(renderer.focusThread).not.toHaveBeenCalled();
    });

    it('rejects a rendered browser row that starts tearing down before activation', async () => {
      const paneLayout = { maximizedLeafId: 'leaf-web' as string | null };
      const browserThread = {
        id: 'web', kind: 'web', projectId: 'alpha', name: 'Browser', status: 'running',
        worktreePath: '/alpha',
      };
      const renderer = createRenderer({
        threads: [browserThread],
        activeProjectId: 'alpha',
        paneLayout,
        selectedSessionKey: 'coven:previous',
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row');
      const selectedSessionKey = renderer.settings.selectedSessionKey;
      renderer.saveSettings.mockClear();

      renderer.browserPaneLifecycle(browserThread).tearingDown = true;
      await row?.emit('click');

      expect(renderer.settings.selectedSessionKey).toBe(selectedSessionKey);
      expect(renderer.saveSettings).not.toHaveBeenCalled();
      expect(renderer.applySetScopeForThread).not.toHaveBeenCalled();
      expect(paneLayout.maximizedLeafId).toBe('leaf-web');
      expect(renderer.focusThread).not.toHaveBeenCalled();
    });

    it('revalidates a local row after switching projects', async () => {
      const paneLayout = { maximizedLeafId: 'leaf-local' as string | null };
      const renderer = createRenderer({
        threads: [{
          id: 'local', projectId: 'alpha', name: 'Local', status: 'running',
          worktreePath: '/alpha',
        }],
        activeProjectId: 'other',
        paneLayout,
        selectedSessionKey: 'coven:previous',
      });
      renderer.render();
      const selectedSessionKey = renderer.settings.selectedSessionKey;
      renderer.saveSettings.mockClear();
      renderer.setActiveProject.mockImplementation(async () => {
        renderer.state.threads[0].hidden = true;
        return true;
      });

      await renderer.sessionListEl.querySelector('.session-row')?.emit('click');

      expect(renderer.setActiveProject).toHaveBeenCalledWith('alpha');
      expect(renderer.settings.selectedSessionKey).toBe(selectedSessionKey);
      expect(renderer.saveSettings).not.toHaveBeenCalled();
      expect(renderer.applySetScopeForThread).not.toHaveBeenCalled();
      expect(paneLayout.maximizedLeafId).toBe('leaf-local');
      expect(renderer.focusThread).not.toHaveBeenCalled();
    });

    it('uses aria-selected for picked membership while keeping aria-current on the active row', async () => {
      const renderer = createRenderer({
        threads,
        activeProjectId: 'alpha',
        activeThreadId: 'local',
        setPicking: { key, picked: ['other'] },
      });
      renderer.render();

      const rows = renderer.sessionListEl.querySelectorAll('.session-row');
      expect(renderer.sessionListEl.getAttribute('aria-multiselectable')).toBe('true');
      expect(rows[0].classList.contains('is-picking')).toBe(true);
      expect(rows[0].classList.contains('active')).toBe(true);
      expect(rows[0].getAttribute('aria-current')).toBe('true');
      expect(rows[0].getAttribute('aria-selected')).toBe('false');
      expect(rows[1].classList.contains('is-picking')).toBe(true);
      expect(rows[1].classList.contains('is-picked')).toBe(true);
      expect(rows[1].getAttribute('aria-current')).toBeNull();
      expect(rows[1].getAttribute('aria-selected')).toBe('true');
      expect(rows[0].title).toBe('Include Local in the set');

      await rows[0].emit('click');

      // Picking must not drag the canvas around under the user.
      expect(renderer.focusThread).not.toHaveBeenCalled();
      expect(renderer.picked()).toEqual(['other', 'local']);
    });

    it('removes aria-multiselectable outside picking mode', () => {
      const renderer = createRenderer({ threads });
      renderer.render();

      expect(renderer.sessionListEl.getAttribute('aria-multiselectable')).toBeNull();
    });

    it('keeps × destructive while a set scopes the canvas', async () => {
      vi.useFakeTimers();
      const renderer = createRenderer({
        threads,
        focusSets: [memberSet],
        scopingSet: { id: 'set-1', name: 'Review', threadIds: ['local'] },
      });
      renderer.render();

      const wrappers = renderer.sessionListEl.querySelectorAll('.session-row-wrap');
      const close = wrappers[0].querySelector('.session-close');
      expect(close?.title).toBe('Stop and close Local');

      await close?.emit('click');

      expect(renderer.removeFromFocusSet).not.toHaveBeenCalled();
      expect(renderer.hideThread).not.toHaveBeenCalled();
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(wrappers[0].querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
      vi.useRealTimers();
    });

    it('keeps × destructive for a pane the scoping set does not contain', async () => {
      vi.useFakeTimers();
      const renderer = createRenderer({
        threads,
        focusSets: [memberSet],
        scopingSet: { id: 'set-1', name: 'Review', threadIds: ['local'] },
      });
      renderer.render();

      const wrappers = renderer.sessionListEl.querySelectorAll('.session-row-wrap');
      await wrappers[1].querySelector('.session-close')?.emit('click');

      expect(renderer.hideThread).not.toHaveBeenCalled();
      expect(renderer.removeFromFocusSet).not.toHaveBeenCalled();
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(wrappers[1].querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
      vi.useRealTimers();
    });

    it('arms destructive confirmation when Delete is pressed on the focused row', async () => {
      vi.useFakeTimers();
      const renderer = createRenderer({
        threads,
        focusSets: [memberSet],
        scopingSet: { id: 'set-1', name: 'Review', threadIds: ['local'] },
      });
      renderer.render();

      const wrappers = renderer.sessionListEl.querySelectorAll('.session-row-wrap');
      const row = wrappers[0].querySelector('.session-row');
      const close = wrappers[0].querySelector('.session-close');
      row?.focus();

      const deleteEvent = await row?.emit('keydown', { key: 'Delete' });
      expect(deleteEvent?.defaultPrevented).toBe(true);
      expect(renderer.removeFromFocusSet).not.toHaveBeenCalled();
      expect(renderer.hideThread).not.toHaveBeenCalled();
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(wrappers[0].querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
      expect(renderer.focusThread).not.toHaveBeenCalled();
      expect(close?.getAttribute('tabindex')).toBe('-1');
      vi.useRealTimers();
    });

    it('returns to all panes when the project header is clicked', async () => {
      const renderer = createRenderer({ threads, focusSets: [memberSet] });
      renderer.render();

      const project = renderer.sessionListEl.querySelector('.session-project');
      const head = renderer.sessionListEl.querySelector('.session-group-head');
      await project?.emit('click', { target: head ?? undefined });

      expect(renderer.clearFocusSet).toHaveBeenCalled();
      expect(renderer.setActiveProject).toHaveBeenCalledWith('alpha');
    });
  });
});
