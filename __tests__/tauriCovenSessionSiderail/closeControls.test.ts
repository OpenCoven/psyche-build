import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mainJs,
  styles,
  indexHtml,
  sessionRowSource,
  extractFunctionSource,
  type RemoteSession,
  createRenderer,
} from './fixtures.js';

describe('Tauri Coven session project rail', () => {
  describe('timed close confirm', () => {
    function armed() {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap')!;
      const row = wrapper.querySelector('.session-row')!;
      const close = wrapper.querySelector('.session-close')!;
      row.focus();
      renderer.armSessionClose(row, close, 'Local', () => {
        renderer.closeThread('local');
      });
      return { renderer, wrapper, row, close };
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
    });
    afterEach(() => { vi.useRealTimers(); });

    it('replaces the × with a counting confirm instead of closing', () => {
      const { renderer, wrapper, row, close } = armed();

      const confirm = wrapper.querySelector('.session-close-confirm');
      expect(confirm?.textContent).toBe('Close · 3');
      expect(confirm?.getAttribute('aria-label')).toBe('Confirm closing Local');
      expect(confirm?.parentNode).toBe(row);
      expect(close.hidden).toBe(true);
      expect(renderer.closeThread).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      expect(confirm?.textContent).toBe('Close · 2');
    });

    it('closes only on a second, deliberate click', async () => {
      const { renderer, wrapper } = armed();

      const confirm = wrapper.querySelector('.session-close-confirm')!;
      const event = await confirm.emit('click');

      expect(renderer.closeThread).toHaveBeenCalledWith('local');
      expect(event.propagationStopped).toBe(true);
      expect(wrapper.querySelector('.session-close-confirm')).toBeNull();
    });

    it('restores focus only when an async close reports failure', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap')!;
      const row = wrapper.querySelector('.session-row')!;
      const close = wrapper.querySelector('.session-close')!;

      renderer.armSessionClose(row, close, 'Local', () => Promise.resolve(false));
      const failedConfirm = wrapper.querySelector('.session-close-confirm')!;
      failedConfirm.focus();
      await failedConfirm.emit('click');
      await Promise.resolve();
      expect(renderer.document.activeElement).toBe(row);

      renderer.armSessionClose(row, close, 'Local', () => Promise.resolve(true));
      const successfulConfirm = wrapper.querySelector('.session-close-confirm')!;
      successfulConfirm.focus();
      await successfulConfirm.emit('click');
      await Promise.resolve();
      expect(renderer.document.activeElement).not.toBe(row);
    });

    it('reports thrown and rejected close failures while restoring focus', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap')!;
      const row = wrapper.querySelector('.session-row')!;
      const close = wrapper.querySelector('.session-close')!;

      renderer.armSessionClose(row, close, 'Local', () => {
        throw new Error('sync failure');
      });
      const thrownConfirm = wrapper.querySelector('.session-close-confirm')!;
      thrownConfirm.focus();
      await thrownConfirm.emit('click');
      expect(renderer.setStatus).toHaveBeenLastCalledWith(
        'Failed to close Local: sync failure',
        'error',
      );
      expect(renderer.document.activeElement).toBe(row);

      renderer.armSessionClose(row, close, 'Local', () => Promise.reject(
        new Error('async failure'),
      ));
      const rejectedConfirm = wrapper.querySelector('.session-close-confirm')!;
      rejectedConfirm.focus();
      await rejectedConfirm.emit('click');
      await Promise.resolve();
      expect(renderer.setStatus).toHaveBeenLastCalledWith(
        'Failed to close Local: async failure',
        'error',
      );
      expect(renderer.document.activeElement).toBe(row);
    });

    it('rejects an overdue confirmation click without waiting for timer callbacks', async () => {
      const { renderer, wrapper, row } = armed();
      const confirm = wrapper.querySelector('.session-close-confirm')!;

      vi.setSystemTime(13_001);
      await confirm.emit('click');

      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(wrapper.querySelector('.session-close-confirm')).toBeNull();
      expect(renderer.document.activeElement === row).toBe(true);
    });

    it('cancels itself when the countdown runs out', () => {
      const { renderer, wrapper, row, close } = armed();

      vi.advanceTimersByTime(3000);

      expect(wrapper.querySelector('.session-close-confirm')).toBeNull();
      expect(close.hidden).toBe(false);
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(renderer.document.activeElement).toBe(row);
    });

    it('returns focus after a Delete-armed countdown expires', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;
      row.focus();

      await row.emit('keydown', { key: 'Delete' });
      expect(renderer.document.activeElement?.classList.contains('session-close-confirm')).toBe(true);

      vi.advanceTimersByTime(3000);

      expect(renderer.document.activeElement).toBe(row);
      expect(row.isConnected).toBe(true);
      expect(renderer.closeThread).not.toHaveBeenCalled();
    });

    it('restores focus to the connected host when Escape disarms confirmation', () => {
      const { renderer, wrapper, row } = armed();

      renderer.disarmSessionClose();

      expect(wrapper.querySelector('.session-close-confirm')).toBeNull();
      expect(renderer.document.activeElement).toBe(row);
      expect(row.isConnected).toBe(true);
      expect(renderer.closeThread).not.toHaveBeenCalled();
    });

    it('makes a non-roving × target the sole roving item after timeout', async () => {
      const renderer = createRenderer({
        threads: [
          { id: 'first', projectId: 'alpha', name: 'First', status: 'running' },
          { id: 'second', projectId: 'alpha', name: 'Second', status: 'running' },
        ],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row').find(
        (candidate) => candidate.dataset.threadId === 'second',
      )!;
      expect(row.getAttribute('tabindex')).toBe('-1');

      await row.querySelector('.session-close')?.emit('click');
      vi.advanceTimersByTime(3000);

      expect(renderer.document.activeElement === row).toBe(true);
      expect(row.getAttribute('tabindex')).toBe('0');
      expect(renderer.sessionListEl.querySelectorAll('[data-tree-item]').filter(
        (item) => item.getAttribute('tabindex') === '0',
      ).map((item) => item.dataset.treeKey)).toEqual([row.dataset.treeKey]);
    });

    it('makes a non-roving context-menu target the sole roving item after Escape', async () => {
      const renderer = createRenderer({
        threads: [
          { id: 'first', projectId: 'alpha', name: 'First', status: 'running' },
          { id: 'second', projectId: 'alpha', name: 'Second', status: 'running' },
        ],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row').find(
        (candidate) => candidate.dataset.threadId === 'second',
      )!;

      await row.emit('contextmenu');
      const actions = renderer.openSessionContextMenu.mock.calls[0]?.[1] as Array<{
        label: string;
        run: () => void;
      }>;
      actions.find((action) => action?.label === 'Stop and close')?.run();
      renderer.disarmSessionClose();

      expect(renderer.document.activeElement === row).toBe(true);
      expect(row.getAttribute('tabindex')).toBe('0');
      expect(renderer.sessionListEl.querySelectorAll('[data-tree-item]').filter(
        (item) => item.getAttribute('tabindex') === '0',
      ).map((item) => item.dataset.treeKey)).toEqual([row.dataset.treeKey]);
    });

    it('drops an armed confirm when the sidebar re-renders under it', () => {
      const { renderer, wrapper, row } = armed();

      renderer.render();

      const replacement = renderer.sessionListEl.querySelector('.session-row')!;
      expect(wrapper.querySelector('.session-close-confirm')).toBeNull();
      expect(row.isConnected).toBe(false);
      expect(replacement).not.toBe(row);
      expect(renderer.document.activeElement).toBe(replacement);
      expect(renderer.sessionListEl.querySelectorAll('[data-tree-item]').filter(
        (item) => item.getAttribute('tabindex') === '0',
      )).toHaveLength(1);
      expect(renderer.closeThread).not.toHaveBeenCalled();
      // The stale interval must not resurrect anything after the re-render.
      vi.advanceTimersByTime(5000);
      expect(renderer.closeThread).not.toHaveBeenCalled();
    });

    it('does not steal composer focus when rerender disarms confirmation', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;
      await row.querySelector('.session-close')?.emit('click');
      expect(row.querySelector('.session-close-confirm')).not.toBeNull();

      renderer.composerInputEl.focus();
      renderer.render();

      expect(renderer.document.activeElement === renderer.composerInputEl).toBe(true);
      expect(renderer.sessionListEl.querySelector('.session-close-confirm')).toBeNull();
    });

    it('does not steal composer focus when an abandoned confirmation times out', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;
      await row.querySelector('.session-close')?.emit('click');
      renderer.composerInputEl.focus();

      vi.advanceTimersByTime(3000);

      expect(row.querySelector('.session-close-confirm')).toBeNull();
      expect(renderer.document.activeElement === renderer.composerInputEl).toBe(true);
      expect(renderer.document.activeElement === row).toBe(false);
      expect(renderer.sessionListEl.querySelectorAll('[data-tree-item]').filter(
        (item) => item.getAttribute('tabindex') === '0',
      )).toHaveLength(1);
      expect(renderer.closeThread).not.toHaveBeenCalled();
    });

    it('does not steal composer focus when Escape disarms an abandoned confirmation', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;
      await row.querySelector('.session-close')?.emit('click');
      renderer.composerInputEl.focus();

      renderer.disarmSessionClose();

      expect(row.querySelector('.session-close-confirm')).toBeNull();
      expect(renderer.document.activeElement === renderer.composerInputEl).toBe(true);
      expect(renderer.document.activeElement === row).toBe(false);
      expect(renderer.sessionListEl.querySelectorAll('[data-tree-item]').filter(
        (item) => item.getAttribute('tabindex') === '0',
      )).toHaveLength(1);
      expect(renderer.closeThread).not.toHaveBeenCalled();
    });
  });

  describe('Coven row close control', () => {
    const session: RemoteSession = {
      id: 'coven-1', projectRoot: '/alpha', cwd: '/alpha', title: 'Agent Coven', status: 'running',
      labels: ['source:psyche-build'],
    };

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('stops and refreshes an eligible Coven session only after confirmation succeeds', async () => {
      const renderer = createRenderer({ sessions: [session] });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;
      const close = row.querySelector('.session-close')!;

      expect(close).not.toBeNull();
      expect(close.title).toBe('Stop and close Agent Coven');
      expect(close.getAttribute('aria-label')).toBe('Stop and close Agent Coven');
      expect(close.getAttribute('tabindex')).toBe('-1');

      const closeEvent = await close.emit('click');
      expect(closeEvent.propagationStopped).toBe(true);
      expect(renderer.openCovenSession).not.toHaveBeenCalled();
      expect(renderer.invoke).not.toHaveBeenCalled();
      expect(row.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');

      const confirmEvent = await row.querySelector('.session-close-confirm')!.emit('click');
      expect(confirmEvent.propagationStopped).toBe(true);
      await vi.waitFor(() => {
        expect(renderer.invoke).toHaveBeenCalledTimes(1);
        expect(renderer.refreshCovenSessions).toHaveBeenCalledTimes(1);
      });
      expect(renderer.refreshCovenSessions).toHaveBeenCalledWith({
        force: true,
        requiredGeneration: 1,
      });
      expect(renderer.invoke).toHaveBeenCalledWith('coven_session_kill', {
        sessionId: 'coven-1',
        session_id: 'coven-1',
      });
      expect(renderer.openCovenSession).not.toHaveBeenCalled();
      expect(renderer.document.activeElement).not.toBe(row);
    });

    it('retains the Coven row and reports an error when native stop fails', async () => {
      const renderer = createRenderer({
        sessions: [session],
        invoke: () => Promise.reject(new Error('daemon refused')),
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;

      await row.querySelector('.session-close')!.emit('click');
      await row.querySelector('.session-close-confirm')!.emit('click');
      await vi.waitFor(() => {
        expect(renderer.setStatus).toHaveBeenCalledWith(
          'Stop and close failed: Error: daemon refused',
          'error',
        );
      });

      expect(renderer.refreshCovenSessions).not.toHaveBeenCalled();
      expect(renderer.sessionListEl.querySelectorAll('.session-row')
        .some((candidate) => candidate.dataset.sessionId === session.id)).toBe(true);
      expect(renderer.document.activeElement).toBe(row);
      expect(renderer.sessionListEl.querySelectorAll('[data-tree-item]').filter(
        (item) => item.getAttribute('tabindex') === '0',
      )).toHaveLength(1);
    });

    it('does not steal focus moved to the composer while a failed Coven close is pending', async () => {
      let rejectInvoke!: (error: Error) => void;
      const pending = new Promise<never>((_resolve, reject) => { rejectInvoke = reject; });
      const renderer = createRenderer({ sessions: [session], invoke: () => pending });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;

      await row.querySelector('.session-close')!.emit('click');
      await row.querySelector('.session-close-confirm')!.emit('click');
      renderer.composerInputEl.focus();
      rejectInvoke(new Error('daemon refused'));
      await vi.waitFor(() => expect(renderer.setStatus).toHaveBeenCalled());

      expect(renderer.document.activeElement).toBe(renderer.composerInputEl);
      expect(renderer.document.activeElement).not.toBe(row);
      expect(renderer.refreshCovenSessions).not.toHaveBeenCalled();
    });

    it('deduplicates native stop calls while one session close is in flight', async () => {
      let resolveInvoke!: () => void;
      const pending = new Promise<void>((resolve) => { resolveInvoke = resolve; });
      const renderer = createRenderer({ sessions: [session], invoke: () => pending });

      const first = renderer.closeCovenSession(session);
      const second = renderer.closeCovenSession(session);
      expect(renderer.invoke).toHaveBeenCalledTimes(1);
      expect(await second).toBe(false);
      expect(renderer.refreshCovenSessions).not.toHaveBeenCalled();

      resolveInvoke();
      expect(await first).toBe(true);
      expect(renderer.refreshCovenSessions).toHaveBeenCalledTimes(1);
    });

    it('allows retrying a Coven close after a rejected native request settles', async () => {
      const invoke = vi.fn()
        .mockRejectedValueOnce(new Error('daemon refused'))
        .mockResolvedValueOnce(null);
      const renderer = createRenderer({ sessions: [session], invoke });

      await expect(renderer.closeCovenSession(session)).resolves.toBe(false);
      await expect(renderer.closeCovenSession(session)).resolves.toBe(true);

      expect(renderer.invoke).toHaveBeenCalledTimes(2);
      expect(renderer.refreshCovenSessions).toHaveBeenCalledTimes(1);
      expect(renderer.refreshCovenSessions).toHaveBeenCalledWith({
        force: true,
        requiredGeneration: 1,
      });
    });

    it('guards Delete on a focused Coven row without activating it', async () => {
      const renderer = createRenderer({ sessions: [session] });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;
      row.focus();

      const event = await row.emit('keydown', { key: 'Delete' });
      expect(event.defaultPrevented).toBe(true);
      expect(renderer.invoke).not.toHaveBeenCalled();
      expect(renderer.openCovenSession).not.toHaveBeenCalled();
      expect(row.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');

      await row.querySelector('.session-close-confirm')!.emit('click');
      await vi.waitFor(() => expect(renderer.invoke).toHaveBeenCalledTimes(1));
      expect(renderer.openCovenSession).not.toHaveBeenCalled();
    });

    it('offers Attach and guarded Stop and close context actions without row activation', async () => {
      const renderer = createRenderer({ sessions: [session] });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;

      await row.emit('contextmenu');
      const actions = renderer.openSessionContextMenu.mock.calls[0]?.[1] as Array<{
        label: string;
        danger?: boolean;
        run: () => void;
      }>;
      expect(actions[0]?.label).toBe('Attach');
      const stop = actions.find((action) => action?.label === 'Stop and close');
      expect(stop).toMatchObject({ label: 'Stop and close', danger: true });

      stop?.run();
      expect(renderer.invoke).not.toHaveBeenCalled();
      expect(renderer.openCovenSession).not.toHaveBeenCalled();
      expect(row.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
      await row.querySelector('.session-close-confirm')!.emit('click');
      await vi.waitFor(() => expect(renderer.invoke).toHaveBeenCalledTimes(1));
      expect(renderer.openCovenSession).not.toHaveBeenCalled();
    });

    it('labels the first context action Focus attachment for attached Coven rows', async () => {
      const renderer = createRenderer({
        sessions: [session],
        threads: [{
          id: 'attached', projectId: 'alpha', name: 'Agent Coven', status: 'running',
          launch: { covenSessionId: session.id },
        }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;

      await row.emit('contextmenu');
      expect(renderer.openSessionContextMenu.mock.calls[0]?.[1]?.[0]?.label)
        .toBe('Focus attachment');
    });

    it('restores roving focus to a Coven row after its confirmation times out', async () => {
      const renderer = createRenderer({ sessions: [session] });
      renderer.render();
      const row = renderer.sessionListEl.querySelectorAll('.session-row')
        .find((candidate) => candidate.dataset.sessionId === session.id)!;
      await row.querySelector('.session-close')!.emit('click');

      vi.advanceTimersByTime(3000);

      expect(renderer.document.activeElement).toBe(row);
      expect(row.getAttribute('tabindex')).toBe('0');
      expect(renderer.invoke).not.toHaveBeenCalled();
    });
  });

  describe('local row close control', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('shows a guarded Stop and close control that closes only after confirmation', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;
      const close = row.querySelector('.session-close')!;

      expect(close).not.toBeNull();
      expect(close.title).toBe('Stop and close Local');
      expect(close.getAttribute('aria-label')).toBe('Stop and close Local');
      expect(close.getAttribute('tabindex')).toBe('-1');

      const closeEvent = await close.emit('click');
      expect(closeEvent.propagationStopped).toBe(true);
      expect(renderer.closeThread).not.toHaveBeenCalled();
      const confirm = row.querySelector('.session-close-confirm')!;
      expect(confirm.textContent).toBe('Close · 3');

      await confirm.emit('click');
      expect(renderer.closeThread).toHaveBeenCalledTimes(1);
      expect(renderer.closeThread).toHaveBeenCalledWith('local');
      expect(renderer.document.activeElement).toBeNull();
      expect(renderer.document.activeElement).not.toBe(row);
    });

    it('guards Delete on the focused local session row', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;
      row.focus();

      const event = await row.emit('keydown', { key: 'Delete' });

      expect(event.defaultPrevented).toBe(true);
      expect(renderer.closeThread).not.toHaveBeenCalled();
      expect(row.querySelector('.session-close-confirm')?.textContent).toBe('Close · 3');
    });

    it('routes context-menu Stop and close through the same confirmation', async () => {
      const renderer = createRenderer({
        threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
      });
      renderer.render();
      const row = renderer.sessionListEl.querySelector('.session-row')!;

      await row.emit('contextmenu');
      const actions = renderer.openSessionContextMenu.mock.calls[0]?.[1] as Array<{
        label: string;
        run: () => void;
      }>;
      const stopAndClose = actions.find((action) => action?.label === 'Stop and close');
      expect(stopAndClose).toBeDefined();

      stopAndClose?.run();
      expect(renderer.closeThread).not.toHaveBeenCalled();
      const confirm = row.querySelector('.session-close-confirm')!;
      expect(confirm.textContent).toBe('Close · 3');

      await confirm.emit('click');
      expect(renderer.closeThread).toHaveBeenCalledTimes(1);
      expect(renderer.closeThread).toHaveBeenCalledWith('local');
    });
  });

  it('mounts the real local rename input beside controls and restores activation after settle', async () => {
    const renderer = createRenderer({
      activeThreadId: 'local',
      realEdit: true,
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });
    renderer.render();

    const wrapper = renderer.sessionListEl.querySelector('.session-row-wrap');
    const activation = wrapper?.querySelector('.session-row');
    const close = wrapper?.querySelector('.session-close');
    const f2Event = await activation?.emit('keydown', { key: 'F2' });
    const input = wrapper?.querySelector('.inline-edit');
    let ancestor = input?.parentNode ?? null;
    let hasButtonAncestor = false;
    while (ancestor) {
      if (ancestor.tagName === 'BUTTON') hasButtonAncestor = true;
      ancestor = ancestor.parentNode;
    }

    expect(f2Event?.defaultPrevented).toBe(true);
    expect(input?.parentNode).toBe(wrapper);
    expect(close?.parentNode).toBe(activation);
    expect(input?.getAttribute('aria-label')).toBe('Session name');
    expect(hasButtonAncestor).toBe(false);
    expect(activation?.classList.contains('inline-edit-hidden')).toBe(true);
    expect(activation?.getAttribute('aria-hidden')).toBe('true');
    expect(activation?.getAttribute('tabindex')).toBe('-1');
    expect(activation?.querySelector('.inline-edit')).toBeNull();

    if (!input) throw new Error('missing local rename input');
    input.value = 'Renamed';
    await input.emit('keydown', { key: 'Enter' });
    expect(renderer.renameThread).toHaveBeenCalledWith('local', 'Renamed');
    expect(activation?.classList.contains('inline-edit-hidden')).toBe(false);
    expect(activation?.getAttribute('aria-hidden')).toBeNull();
    expect(activation?.getAttribute('tabindex')).toBe('0');
    expect(renderer.sessionListEl.querySelector('.session-title')?.textContent).toBe('Renamed');

    const rerenderedWrapper = renderer.sessionListEl.querySelector('.session-row-wrap');
    const rerenderedActivation = rerenderedWrapper?.querySelector('.session-row');
    const rerenderedTitle = rerenderedActivation?.querySelector('.session-title');
    expect(renderer.document.activeElement).toBe(rerenderedActivation);
    await rerenderedActivation?.emit('dblclick', {
      target: rerenderedTitle ?? rerenderedActivation,
    });
    const cancelInput = rerenderedWrapper?.querySelector('.inline-edit');
    expect(rerenderedActivation?.classList.contains('inline-edit-hidden')).toBe(true);
    if (!cancelInput) throw new Error('missing local cancel input');
    cancelInput.value = 'Discarded';
    await cancelInput.emit('keydown', { key: 'Escape' });
    expect(renderer.renameThread).toHaveBeenCalledTimes(1);
    expect(rerenderedActivation?.classList.contains('inline-edit-hidden')).toBe(false);
    expect(rerenderedActivation?.getAttribute('aria-hidden')).toBeNull();
    expect(rerenderedActivation?.getAttribute('tabindex')).toBe('0');
    expect(renderer.sessionListEl.querySelector('.session-title')?.textContent).toBe('Renamed');
    const cancelledActivation = renderer.sessionListEl
      .querySelector('.session-row-wrap')
      ?.querySelector('.session-row');
    expect(renderer.document.activeElement).toBe(cancelledActivation);
  });

  it('keeps local row controls and scoped mixed-source styles', () => {
    expect(styles).toMatch(/\.session-row-wrap\s*\{[^}]*position:\s*relative;/s);
    expect(styles).toMatch(/\.session-row\.inline-edit-hidden\s*\{[^}]*visibility:\s*hidden;/s);
    expect(styles).toMatch(/\.session-row-wrap\s*>\s*\.inline-edit\s*\{[^}]*position:\s*absolute;/s);
    expect(styles).toMatch(/\.session-close\s*\{[^}]*opacity:\s*1;/s);
    expect(styles).not.toMatch(/\.session-row-wrap:focus-within\s+\.session-close/);
    expect(styles).toMatch(/\.session-close:focus-visible\s*\{[^}]*outline:/s);
    expect(styles).not.toMatch(/\.session-close:focus-visible\s*\{[^}]*opacity:/s);
    expect(styles).toMatch(/\.session-row-wrap:hover\s+\.session-row:not\(\.active\)/);
    expect(styles).not.toMatch(/\.session-row-wrap:hover\s+\.session-row\s*\{/);
    expect(styles).toMatch(
      /\.session-row,\s*\.session-coven-row\s*\{[^}]*padding:\s*6px 8px;[^}]*border-radius:\s*7px;/s,
    );
    // The 44px row is the sidebar's scanning rhythm.
    expect(styles).toMatch(/\.session-row\s*\{\s*min-height:\s*var\(--session-row-h\);/);
    // Selection is a neutral fill; only the focus bar is violet.
    expect(styles).toMatch(/\.session-row\.active\s*\{[^}]*background:\s*var\(--surface-3\);/s);
    // The rule that wins: well clear of the hover fill, so the focused session stands out.
    const fill = Number(styles.match(/--focused-row-fill: rgba\(var\(--rgb-ink\), ([\d.]+)\);/)?.[1]);
    const hover = Number(styles.match(/--hover-fill: rgba\(var\(--rgb-ink\), ([\d.]+)\);/)?.[1]);
    expect(fill).toBeGreaterThanOrEqual(hover * 3);
    expect(styles.slice(styles.lastIndexOf('\n.session-row.active {')).split('}')[0])
      .toContain('background: var(--focused-row-fill);');
    expect(styles).toMatch(/\.session-glyph\.git-dirty\s*\{\s*color:\s*var\(--warn\);/);
    expect(styles).toMatch(/\.session-disclosure\s*\{[^}]*background:\s*transparent;/s);
    expect(styles).toMatch(
      /\.session-status\s*\{[^}]*flex-direction:\s*row;[^}]*white-space:\s*nowrap;/s,
    );
    expect(styles).toMatch(/\.session-status\.status-attention\s*\{[^}]*color:\s*var\(--warn\);/s);
    expect(styles).toMatch(/\.session-close-confirm\s*\{[^}]*animation:\s*close-confirm-slide/s);
    expect(styles).toMatch(/\.session-row-wrap\s*\{[^}]*position:\s*relative;/s);
    expect(styles).toMatch(/\.session-row\.inline-edit-hidden\s*\{[^}]*visibility:\s*hidden;/s);
    expect(styles).toMatch(/\.session-row-wrap\s*>\s*\.inline-edit\s*\{[^}]*position:\s*absolute;/s);
    expect(styles).toContain('.coven-tone-ok');
    expect(styles).toContain('.session-inline-state');
    const rendererSource = extractFunctionSource(mainJs, 'renderSessionList');
    expect(rendererSource).toContain('PsycheSessions.buildSidebarProjectModel');
    expect(rendererSource).toContain('localSessions: visibleLocalRows');
    expect(rendererSource).toContain('covenSessions: remoteRows');
    expect(rendererSource).toContain('covenDiscovery');
    expect(rendererSource).toContain('createSessionRow');
    expect(rendererSource).not.toContain('aria-pressed');
    expect(mainJs).not.toContain('function createCovenSessionRow(');
    const rowSource = sessionRowSource;
    expect(rowSource).toContain('document.createElement("div")');
    expect(rowSource).not.toContain('document.createElement("button")');
    expect(rowSource).toContain('role", "treeitem');
    expect(rowSource).toContain('aria-selected');
    expect(rowSource).toContain('setSessionGlyph(icon, rowModel.agent, rowModel.kind);');
  });

  it('keeps honest shell sequencing and promotes the rendered list to a tree', () => {
    expect(indexHtml).toContain(
      '<div class="session-list" id="session-list" role="tree" aria-label="Sessions by project"></div>',
    );
    const rendererSource = extractFunctionSource(mainJs, 'renderSessionList');
    expect(rendererSource).toContain('sessionListEl.setAttribute("role", "tree")');
    const renderer = createRenderer({
      threads: [{ id: 'local', projectId: 'alpha', name: 'Local', status: 'running' }],
    });
    renderer.render();
    const tree = renderer.sessionListEl;
    expect(tree.querySelector('.session-project')?.getAttribute('aria-level')).toBe('1');
    // Two levels: the branch leads the row's second line instead of a group.
    expect(tree.querySelector('.session-branch')).toBeNull();
    expect(tree.querySelector('.session-row')?.getAttribute('aria-level')).toBe('2');
  });
});
