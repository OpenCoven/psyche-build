import { describe, expect, it } from 'vitest';
import {
  mainJs,
  indexHtml,
  functionSource,
} from './fixtures.js';

describe('Tauri agent picker', () => {
  it('keeps shell, agent, browser, and Git launch hints distinct across menus, empty state, and help', () => {
    expect(indexHtml).toMatch(
      /id="new-pane-term"[\s\S]*?Shell — login shell[\s\S]*?<span class="new-pane-key">⌃T<\/span>/,
    );
    expect(indexHtml).toMatch(
      /id="new-pane-agent"[\s\S]*?Agent — Coven CLI[\s\S]*?<span class="new-pane-key">⌃A<\/span>/,
    );
    expect(indexHtml).toMatch(
      /id="new-pane-web"[\s\S]*?Browser — web[\s\S]*?<span class="new-pane-key">Web \+<\/span>/,
    );
    expect(indexHtml).toMatch(
      /id="new-pane-git"[\s\S]*Git — changes and commits[\s\S]*<span class="new-pane-key">⌘G<\/span>/,
    );
    expect(indexHtml).not.toMatch(
      /id="new-pane-web"[\s\S]*?<span class="new-pane-key">⌘⌥B<\/span>/,
    );

    const emptyState = functionSource('renderTerminalEmptyState');
    expect(emptyState).toContain('data-empty-action="term"');
    expect(emptyState).toContain('<span class="glyph mono">❯_</span>Terminal<span class="key">⌘T</span>');
    expect(emptyState).toContain('data-empty-action="agent"');
    expect(emptyState).toContain('<span class="glyph">✳</span>Agent<span class="key">⌘D</span>');
    expect(emptyState).toContain('<span class="glyph">◍</span>Browser<span class="key">Web +</span>');
    expect(emptyState).not.toContain('<span class="glyph">◍</span>Browser<span class="key">⌘⌥B</span>');

    expect(mainJs).toMatch(/\["New terminal pane", "⌘T"\]/);
    expect(mainJs).toMatch(/\["New shell pane", "⌃T"\]/);
    expect(mainJs).toMatch(/\["Open the composer", "⌘F"\]/);
    expect(mainJs).toMatch(/\["Show or hide the composer", "⌘⇧K"\]/);
    expect(mainJs).toMatch(/\["Clear the focused terminal", "⌘K"\]/);
    expect(mainJs).toMatch(/\["Choose an agent", "⌘D"\]/);
    expect(mainJs).toMatch(/\["New agent pane \(Coven CLI\)", "⌃A"\]/);
    expect(mainJs).toMatch(/\["New browser tab", "Web pane \+"\]/);
    expect(mainJs).toMatch(/\["Open or focus Git", "⌘G"\]/);
    expect(mainJs).toContain('desc: "Spawn a new Coven CLI thread"');
    expect(mainJs).toContain('toast("Coven CLI opened")');
    expect(mainJs).not.toMatch(/\["Toggle the tools dock", "⌘⌥B"\]/);
    expect(mainJs).not.toMatch(/\["New agent pane \(Coven CLI\)", "⌘T"\]/);
    expect(mainJs).not.toMatch(/\["New browser tab", "focus Web, then ⌘T"\]/);
    expect(mainJs).not.toMatch(/\["Open the composer", "⌘K"\]/);
    expect(mainJs).not.toMatch(/\["Choose an agent", "⌘P"\]/);
  });

  it('routes manual shell and agent launch surfaces through the intended entry points', () => {
    const toggleSource = functionSource('toggleNewPaneMenu');
    expect(toggleSource).toContain('if (!newPaneMenuEl) { createTerminalPane(); return; }');

    expect(mainJs).toMatch(
      /onMenuClick\("new-pane-term", async function \(\) \{[\s\S]*?createTerminalPane\(\)[\s\S]*?\}\);/,
    );
    expect(mainJs).not.toMatch(
      /onMenuClick\("new-pane-term", async function \(\) \{[\s\S]*?runNewShellCommand\(\)/,
    );
    expect(mainJs).toMatch(
      /onMenuClick\("new-pane-agent", async function \(\) \{[\s\S]*?runNewThreadCommand\(\)[\s\S]*?\}\);/,
    );
    expect(mainJs).toMatch(/onMenuClick\("new-pane-git", openGitPaneFromNewPaneMenu\)/);
    expect(functionSource('openGitPaneFromNewPaneMenu')).toContain('openOrFocusGitPane()');
    expect(mainJs).toMatch(
      /cmd: "\/git",[\s\S]*desc: "Open or focus the Git pane"[\s\S]*openOrFocusGitPane\(\)/,
    );

    const emptyState = functionSource('renderTerminalEmptyState');
    expect(emptyState).toContain('if (action === "term") createTerminalPane();');
    expect(emptyState).toContain('else if (action === "agent") openAgentPicker();');
    expect(emptyState).toContain('else openBlankBrowserTab();');
  });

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

  it('supports standard non-modal keyboard navigation for the New Pane menu', () => {
    expect(indexHtml).toMatch(/id="rail-new-tab"[\s\S]*aria-controls="new-pane-menu"/);
    const items: Array<{ disabled: boolean; focus: () => void; click: () => void }> = [];
    const trigger = {
      attributes: {} as Record<string, string>,
      focusCalls: 0,
      setAttribute(name: string, value: string) { this.attributes[name] = value; },
      focus() { this.focusCalls += 1; },
    };
    const menu = {
      hidden: true,
      querySelectorAll: () => items,
    };
    const document = {
      activeElement: null as unknown,
      getElementById: (id: string) => id === 'rail-new-tab' ? trigger : null,
    };
    const clicks = [0, 0, 0];
    for (let index = 0; index < 3; index += 1) {
      items.push({
        disabled: false,
        focus: () => { document.activeElement = items[index]; },
        click: () => { clicks[index] += 1; },
      });
    }
    const source = [
      'beginCompositorTransition',
      'newPaneMenuItems', 'focusNewPaneMenuItem', 'closeNewPaneMenu',
      'toggleNewPaneMenu', 'handleNewPaneMenuKeydown',
    ].map(functionSource).join('\n');
    const api = Function(
      'document', 'menu',
      `"use strict";
       var newPaneMenuEl = menu;
       var newPaneMenuHeadEl = { textContent: '' };
       var activeProject = function () { return null; };
       var selectedWorktree = function () { return null; };
       var createTerminalPane = function () { throw new Error('menu is present'); };
       ${source}
       return { toggleNewPaneMenu, handleNewPaneMenuKeydown };`,
    )(document, menu) as {
      toggleNewPaneMenu: () => void;
      handleNewPaneMenuKeydown: (event: {
        key: string;
        preventDefault: () => void;
      }) => boolean;
    };
    const key = (value: string) => {
      let prevented = 0;
      return {
        event: { key: value, preventDefault: () => { prevented += 1; } },
        prevented: () => prevented,
      };
    };

    api.toggleNewPaneMenu();
    expect(menu.hidden).toBe(false);
    expect(document.activeElement).toBe(items[0]);
    expect(trigger.attributes['aria-expanded']).toBe('true');

    const down = key('ArrowDown');
    expect(api.handleNewPaneMenuKeydown(down.event)).toBe(true);
    expect(document.activeElement).toBe(items[1]);
    expect(down.prevented()).toBe(1);
    api.handleNewPaneMenuKeydown(key('End').event);
    expect(document.activeElement).toBe(items[2]);
    api.handleNewPaneMenuKeydown(key('Enter').event);
    expect(clicks).toEqual([0, 0, 1]);
    api.handleNewPaneMenuKeydown(key('Home').event);
    api.handleNewPaneMenuKeydown(key(' ').event);
    expect(clicks).toEqual([1, 0, 1]);

    const escape = key('Escape');
    expect(api.handleNewPaneMenuKeydown(escape.event)).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(trigger.focusCalls).toBe(1);
    expect(escape.prevented()).toBe(1);

    api.toggleNewPaneMenu();
    const tab = key('Tab');
    expect(api.handleNewPaneMenuKeydown(tab.event)).toBe(false);
    expect(menu.hidden).toBe(true);
    expect(tab.prevented()).toBe(0);
  });

  it('moves keyboard New Pane Git activation into a visible Git control after it opens', async () => {
    let activation: Promise<unknown> | null = null;
    const trigger = {
      setAttribute: () => undefined,
      focus: () => undefined,
    };
    const document = {
      activeElement: null as unknown,
      getElementById: (id: string) => {
        if (id === 'rail-new-tab') return trigger;
        if (id === 'new-pane-git') return gitItem;
        if (id === 'git-surface') return gitSurface;
        return null;
      },
    };
    const gitTab = {
      focus: () => { document.activeElement = gitTab; },
    };
    const gitSurface = {
      isConnected: true,
      querySelector: () => gitTab,
    };
    let clickHandler: (() => unknown) | null = null;
    const gitItem = {
      disabled: false,
      focus: () => { document.activeElement = gitItem; },
      click: () => { activation = Promise.resolve(clickHandler && clickHandler()); },
      addEventListener: (type: string, handler: () => unknown) => {
        if (type === 'click') clickHandler = handler;
      },
    };
    const menu = {
      hidden: true,
      querySelectorAll: () => [gitItem],
    };
    const source = [
      'beginCompositorTransition',
      'newPaneMenuItems', 'focusNewPaneMenuItem', 'closeNewPaneMenu',
      'toggleNewPaneMenu', 'handleNewPaneMenuKeydown', 'onMenuClick',
      'focusGitPaneEntry', 'openGitPaneFromNewPaneMenu',
    ].map(functionSource).join('\n');
    const api = Function(
      'document', 'menu', 'openOrFocusGitPane',
      `"use strict";
       var newPaneMenuEl = menu;
       var newPaneMenuHeadEl = { textContent: '' };
       var activeProject = function () { return null; };
       var selectedWorktree = function () { return null; };
       var createTerminalPane = function () { throw new Error('menu is present'); };
       ${source}
       onMenuClick('new-pane-git', openGitPaneFromNewPaneMenu);
       return { toggleNewPaneMenu, handleNewPaneMenuKeydown };`,
    )(
      document,
      menu,
      async () => ({ id: 'git' }),
    ) as {
      toggleNewPaneMenu: () => void;
      handleNewPaneMenuKeydown: (event: {
        key: string;
        preventDefault: () => void;
      }) => boolean;
    };

    api.toggleNewPaneMenu();
    expect(document.activeElement).toBe(gitItem);
    api.handleNewPaneMenuKeydown({ key: 'Enter', preventDefault: () => undefined });
    await activation;
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(gitTab);
  });

  it('keeps Coven startup behind explicit launch surfaces', () => {
    expect(functionSource('setActiveProject')).not.toContain('ensureProjectCoven');
    expect(functionSource('setActiveProject')).not.toContain('openCovenSession');
    expect(functionSource('openProjectPicker')).not.toContain('ensureProjectCoven');
    expect(functionSource('openProjectPicker')).not.toContain('openCovenSession');
    expect(functionSource('boot')).not.toContain('ensureProjectCoven');
    expect(functionSource('boot')).not.toContain('openCovenSession');
  });
});
