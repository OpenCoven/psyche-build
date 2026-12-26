import React from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { inputFixture } from './helpers/inputFixture.js';
import { useInputHandling } from '../src/hooks/useInputHandling.js';

// Capture decoded Ink events so the terminal cannot treat Ctrl+C as a process exit.
const { register } = vi.hoisted(() => ({
  register: vi.fn<(handler: (input: string, key: Partial<import('ink').Key>) => Promise<void>) => void>(),
}));
vi.mock('ink', async (original) => ({ ...await original<typeof import('ink')>(), useInput: register }));
vi.mock('../src/utils/remotePaneActions.js', () => ({
  drainRemotePaneActions: vi.fn(async () => []),
  getCurrentTmuxSessionName: vi.fn(() => null),
}));

function Harness({ params }: { params: ReturnType<typeof inputFixture> }) {
  useInputHandling(params);
  return null;
}

function mount(overrides: Parameters<typeof inputFixture>[0]) {
  register.mockClear();
  const params = inputFixture(overrides);
  const { unmount } = render(<Harness params={params} />);
  const press = register.mock.lastCall?.[0];
  if (!press) throw new Error('No input handler registered');
  return { params, press, unmount };
}

describe('input precedence', () => {
  it('keeps Ctrl+C inside a colon command, then lets it quit while busy', async () => {
    const { params, press, unmount } = mount({ runningCommand: true, quitConfirmMode: true });
    try {
      await press(':', {});
      await press('x', {});
      await press('c', { ctrl: true });
      expect(params.cleanExit).not.toHaveBeenCalled();
      await press('', { return: true });
      expect(params.setStatusMessage).toHaveBeenCalledWith('Unknown command: :x');
      await press('c', { ctrl: true });
      expect(params.cleanExit).toHaveBeenCalledOnce();
    } finally {
      unmount();
    }
  });

  it('consumes mouse releases before rename and cancels rename before quit', async () => {
    const { params, press, unmount } = mount({
      quitConfirmMode: true,
      inlineRename: { target: { kind: 'pane', paneId: 'psyche-1' }, value: '', cursor: 0 },
      setInlineRename: vi.fn(),
    });
    try {
      await press('[<0;2;5m', {});
      expect(params.setInlineRename).not.toHaveBeenCalled();
      await press('c', { ctrl: true });
      expect(params.setInlineRename).toHaveBeenCalledWith(null);
      expect(params.cleanExit).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
