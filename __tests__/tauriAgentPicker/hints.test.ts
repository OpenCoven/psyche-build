import { describe, expect, it } from 'vitest';
import {
  mainJs,
  indexHtml,
  stylesCss,
  functionSource,
} from './fixtures.js';

// New sessions are shells only for now, so nothing in the window starts an
// agent. These tests hold the kept launch path and its recovery to their
// contract, so that a launch surface can come back on top of it.
describe('Tauri session launch', () => {

  it('keeps the compositor hint until the transitioning element itself finishes', () => {
    const classes = new Set<string>();
    const listeners = new Map<string, (event: { target: unknown }) => void>();
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const element = {
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
      },
      addEventListener: (type: string, listener: (event: { target: unknown }) => void) => {
        listeners.set(type, listener);
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
      __compositorTransitionCleanup: null as null | (() => void),
    };
    const begin = Function(
      'window',
      `"use strict";
       ${functionSource('beginCompositorTransition')}
       return beginCompositorTransition;`,
    )({
      setTimeout(callback: () => void) {
        const id = nextTimer;
        nextTimer += 1;
        timers.set(id, callback);
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    }) as (target: typeof element) => void;

    begin(element);
    expect(classes.has('is-transitioning')).toBe(true);

    listeners.get('transitionend')?.({ target: {} });
    expect(classes.has('is-transitioning')).toBe(true);

    listeners.get('transitionend')?.({ target: element });
    expect(classes.has('is-transitioning')).toBe(false);
    expect(listeners.size).toBe(0);
    expect(timers.size).toBe(0);
  });

  it('keeps Coven startup behind explicit launch surfaces', () => {
    expect(functionSource('setActiveProject')).not.toContain('ensureProjectCoven');
    expect(functionSource('setActiveProject')).not.toContain('openCovenSession');
    expect(functionSource('startAddedProject')).not.toContain('ensureProjectCoven');
    expect(functionSource('startAddedProject')).not.toContain('openCovenSession');
    expect(functionSource('boot')).not.toContain('ensureProjectCoven');
    expect(functionSource('boot')).not.toContain('openCovenSession');
  });

  it('offers one way to start a session, with the same hint everywhere', () => {
    expect(indexHtml).toMatch(/id="rail-new-tab"[^>]*title="New session \(⌘T\)"/);
    for (const gone of ['new-pane-', 'agent-picker']) {
      expect(indexHtml).not.toContain(gone);
      expect(mainJs).not.toContain(gone);
      expect(stylesCss).not.toContain(gone);
    }

    const emptyState = functionSource('renderTerminalEmptyState');
    expect(emptyState).toContain('data-empty-action="term"');
    expect(emptyState).toContain('⌘T');
    expect(emptyState).not.toContain('agent');

    expect(mainJs).toMatch(/\["New session", "⌘T · ⌃T"\]/);
    expect(mainJs).toMatch(/\["Open the composer", "⌘F"\]/);
    expect(mainJs).toMatch(/\["Show or hide the composer", "⌘⇧K"\]/);
    expect(mainJs).toMatch(/\["Clear the focused terminal", "⌘K"\]/);
    expect(mainJs).toMatch(/\["New browser tab", "Web pane \+"\]/);
    expect(mainJs).toMatch(/\["Open or focus Git", "⌘G"\]/);
    expect(mainJs).not.toMatch(/\["(?:Choose an agent|New agent pane[^"]*)"/);
    expect(mainJs).not.toMatch(/\["Toggle the tools dock", "⌘⌥B"\]/);
    expect(mainJs).not.toMatch(/\["Open the composer", "⌘K"\]/);
  });

  it('sends every launch surface straight to a shell in the current project', () => {
    expect(mainJs).toContain('onRailClick("rail-new-tab", startNewSession);');
    expect(mainJs).toMatch(
      /cmd: "\/git",[\s\S]*desc: "Open or focus the Git pane"[\s\S]*openOrFocusGitPane\(\)/,
    );
    expect(mainJs).not.toMatch(/cmd: "\/new-(?:thread|psyche)"/);

    const emptyState = functionSource('renderTerminalEmptyState');
    expect(emptyState).toContain('=== "web" && activeProject()) openBlankBrowserTab();');
    expect(emptyState).toContain('else startNewSession();');
  });
});
