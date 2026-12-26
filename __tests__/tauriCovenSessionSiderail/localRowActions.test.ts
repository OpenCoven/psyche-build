import { describe, expect, it, vi } from 'vitest';
import {
  PsychePanes,
  type Project,
  type LocalThread,
  createRenderer,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  describe('acting on a local row', () => {
    const threads = [
      { id: 'local', projectId: 'alpha', name: 'Local', status: 'running', worktreePath: '/alpha' },
      { id: 'other', projectId: 'alpha', name: 'Other', status: 'running', worktreePath: '/alpha' },
    ] as never;

    it.each(['row', 'context menu'] as const)(
      'keeps fullscreen when a session on another branch is picked from its %s',
      async (activation) => {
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
        const renderer = createRenderer({
          projects: [project],
          threads: [
            { id: 'source', projectId: 'alpha', name: 'Source', status: 'running', worktreePath: '/alpha/a' },
            { id: 'target', projectId: 'alpha', name: 'Target', status: 'running', worktreePath: '/alpha/b' },
          ],
          activeProjectId: project.id,
          activeThreadId: 'source',
          paneLayout: { maximizedLeafId: 'leaf-b' },
        });
        renderer.render();

        const row = renderer.sessionListEl.querySelectorAll('.session-row')
          .find((candidate) => candidate.dataset.threadId === 'target');
        if (activation === 'row') {
          await row?.emit('click');
        } else {
          await row?.emit('contextmenu');
          const actions = renderer.openSessionContextMenu.mock.calls[0]?.[1] as Array<{
            label: string;
            run: () => unknown;
          }>;
          await actions.find((action) => action.label === 'Focus')!.run();
        }

        expect(renderer.activateProjectWorktree).toHaveBeenCalledWith(
          project,
          '/alpha/b',
          { refreshStatus: false },
        );
        expect(renderer.focusThread).toHaveBeenCalledExactlyOnceWith('target', {
          preserveFullscreenLeafId: 'leaf-b',
        });
        expect(renderer.saveSettings).toHaveBeenCalledOnce();
      },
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
      expect(paneLayout.maximizedLeafId).toBe('leaf-local');
      expect(renderer.focusThread).not.toHaveBeenCalled();
    });

    it('arms a timed confirmation from ×, without hiding or closing yet', async () => {
      vi.useFakeTimers();
      const renderer = createRenderer({ threads });
      renderer.render();

      const wrappers = renderer.sessionListEl.querySelectorAll('.session-row-wrap');
      const close = wrappers[0].querySelector('.session-close');
      expect(close?.title).toBe('Stop and close Local');

      await close?.emit('click');

      expect(renderer.hideThread).not.toHaveBeenCalled();
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(wrappers[0].querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
      vi.useRealTimers();
    });

    it('arms destructive confirmation when Delete is pressed on the focused row', async () => {
      vi.useFakeTimers();
      const renderer = createRenderer({ threads });
      renderer.render();

      const wrappers = renderer.sessionListEl.querySelectorAll('.session-row-wrap');
      const row = wrappers[0].querySelector('.session-row');
      const close = wrappers[0].querySelector('.session-close');
      row?.focus();

      const deleteEvent = await row?.emit('keydown', { key: 'Delete' });
      expect(deleteEvent?.defaultPrevented).toBe(true);
      expect(renderer.hideThread).not.toHaveBeenCalled();
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(wrappers[0].querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
      expect(renderer.focusThread).not.toHaveBeenCalled();
      expect(close?.getAttribute('tabindex')).toBe('-1');
      vi.useRealTimers();
    });

    it('selects the project when its header is clicked', async () => {
      const renderer = createRenderer({ threads });
      renderer.render();

      const project = renderer.sessionListEl.querySelector('.session-project');
      const head = renderer.sessionListEl.querySelector('.session-group-head');
      await project?.emit('click', { target: head ?? undefined });

      expect(renderer.setActiveProject).toHaveBeenCalledWith('alpha');
    });
  });
});
