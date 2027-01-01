import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const web = 'native/desktop/psyche-build-tauri/web';
const filters = await import(pathToFileURL(resolve(`${web}/sessions/project-filter.mjs`)).href);
const mainJs = readFileSync(`${web}/main.js`, 'utf8');
const indexHtml = readFileSync(`${web}/index.html`, 'utf8');
const stylesCss = readFileSync(`${web}/styles.css`, 'utf8');

function functionSource(name: string): string {
  const start = mainJs.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start === -1) throw new Error(`missing function ${name}`);
  let depth = 0;
  for (let index = mainJs.indexOf('{', start); index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}' && --depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

const holdMs = Number(mainJs.match(/var PROJECT_CLOSE_HOLD_MS = (\d+);/)?.[1]);

class FakeElement {
  hidden = false;
  disabled = false;
  className = '';
  textContent = '';
  title = '';
  type = '';
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, (event?: unknown) => unknown>();
  properties = new Map<string, string>();
  style = { setProperty: (name: string, value: string) => { this.properties.set(name, value); } };
  rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  constructor(private readonly page: { activeElement: FakeElement | null }) {}
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  appendChild(child: FakeElement) { child.parentNode = this; this.children.push(child); return child; }
  replaceChildren() { this.children = []; }
  addEventListener(name: string, run: (event?: unknown) => unknown) { this.listeners.set(name, run); }
  getBoundingClientRect() { return this.rect; }
  fire(name: string, event: Record<string, unknown> = {}) {
    const sent = { preventDefault: vi.fn(), ...event };
    this.listeners.get(name)?.(sent);
    return sent;
  }
  focus() {
    const before = this.page.activeElement;
    if (before === this) return;
    this.page.activeElement = this;
    before?.fire('blur');
  }
  click(detail = 1) { return this.listeners.get('click')?.({ detail }); }
  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
  querySelectorAll(selector: string) {
    if (selector !== 'button') throw new Error(`unexpected selector ${selector}`);
    return this.descendants().filter((element) => element.type === 'button');
  }
  querySelector(selector: string) {
    return this.descendants().find((element) => element.className.split(' ').includes(selector.slice(1))) ?? null;
  }
  text(className: string) {
    return this.descendants().find((element) => element.className === className)?.textContent;
  }
}

type Project = { id: string; name: string; root: string; closing?: boolean };
type Thread = { projectId: string; kind: string; status: string; persistentLive?: boolean };

function harness(projects: Project[], activeId: string | null = projects[0]?.id ?? null, projectFilter: string[] = [], threads: Thread[] = []) {
  const page = { activeElement: null as FakeElement | null };
  const element = () => new FakeElement(page);
  const button = element();
  const menu = element();
  menu.hidden = true;
  const settings = { projectFilter };
  const setActiveProject = vi.fn(async (id: string) => { activeId = id; return true; });
  const saveSettings = vi.fn();
  const openAddProject = vi.fn();
  const scheduleBrowserBounds = vi.fn();
  const showStatusError = vi.fn();
  const removeProject = vi.fn(async (id: string, _options?: unknown) => {
    projects.splice(projects.findIndex((project) => project.id === id), 1);
    return true;
  });
  const api = Function(
    'document', 'state', 'projectSelectEl', 'projectMenuEl', 'activeProject', 'setActiveProject',
    'openAddProject', 'scheduleBrowserBounds', 'PsycheSessions', 'projectAppearances',
    'settings', 'saveSettings', 'renderSessionList', 'renderWorkspaceTitle', 'removeProject', 'showStatusError',
    `"use strict";
    var projectFilterChange = Promise.resolve();
    var PROJECT_CLOSE_HOLD_MS = ${holdMs};
    ${['projectMenuOpen', 'projectMenuHint', 'createProjectMenuItem', 'renderProjectMenu', 'projectMenuItems',
      'openProjectMenu', 'closeProjectMenu', 'toggleProjectMenu', 'showOnlyProject', 'handleProjectMenuKeydown',
      'syncProjectMenuChecks', 'changeProjectFilter', 'threadIsToolPane', 'runningTerminalCount',
      'closeProjectFromMenu', 'setUpHoldToClose', 'runningTerminalsLabel',
      'projectMenuCovers'].map(functionSource).join('\n')}
    return { openProjectMenu, closeProjectMenu, toggleProjectMenu, handleProjectMenuKeydown, projectMenuCovers };`,
  )(
    Object.assign(page, { createElement: element }),
    { projects, threads },
    button,
    menu,
    () => projects.find((project) => project.id === activeId) ?? projects[0] ?? null,
    setActiveProject,
    openAddProject,
    scheduleBrowserBounds,
    {
      ...filters,
      resolveProjectAppearance: (project: Project) => ({
        accent: { rgb: `rgb-${project.id}` },
        glyph: project.id === 'glyphed' ? { value: '✦' } : null,
      }),
    },
    {},
    settings,
    saveSettings,
    vi.fn(),
    vi.fn(),
    removeProject,
    showStatusError,
  ) as {
    openProjectMenu: () => void;
    closeProjectMenu: (restoreFocus?: boolean) => void;
    toggleProjectMenu: () => void;
    handleProjectMenuKeydown: (event: unknown) => boolean;
    projectMenuCovers: (rect: unknown) => boolean;
  };
  const buttons = () => menu.querySelectorAll('button');
  const items = () => buttons().filter((item) => item.className.startsWith('project-menu-item'));
  const only = (name: string) => buttons().find((item) => item.getAttribute('aria-label') === `Show only ${name}`)!;
  const close = (name: string) => buttons().find((entry) => (
    entry.className.startsWith('project-menu-close') && entry.parentNode === item(name).parentNode
  ))!;
  const says = (name: string) => close(name).text('project-menu-close-label');
  /** Presses the close button and holds it for this long. */
  const hold = async (name: string, ms = holdMs) => {
    close(name).fire('pointerdown', { button: 0 });
    await vi.advanceTimersByTimeAsync(ms);
  };
  const item = (name: string) => items().find((entry) => entry.text('project-menu-name') === name)!;
  const checked = () => items().filter((entry) => entry.getAttribute('aria-checked') === 'true')
    .map((entry) => entry.text('project-menu-name'));
  const press = (key: string) => {
    const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    return { handled: api.handleProjectMenuKeydown(event), event };
  };
  return { api, page, button, menu, items, item, only, close, says, hold, removeProject, showStatusError, checked, press, settings, setActiveProject, openAddProject, scheduleBrowserBounds };
}

const build: Project = { id: 'build', name: 'psyche-build', root: '/code/opencoven/psyche-build' };
const coven: Project = { id: 'coven', name: 'coven', root: '/code/opencoven/coven' };
const familiars: Project = { id: 'glyphed', name: 'familiars', root: '/code/opencoven/familiars' };

describe('project selector', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sits right after the sidebar toggle and owns its menu', () => {
    const titlebar = indexHtml.slice(indexHtml.indexOf('<header'), indexHtml.indexOf('</header>'));
    expect(titlebar.indexOf('id="project-select"')).toBeGreaterThan(titlebar.indexOf('id="sidebar-collapse"'));
    expect(titlebar.indexOf('id="project-select"')).toBeLessThan(titlebar.indexOf('class="titlebar-sidebar"'));
    expect(titlebar).toMatch(/id="project-select"[^>]*aria-expanded="false"[^>]*aria-controls="project-menu"/);
    expect(titlebar).toMatch(/id="project-menu" role="menu"[^>]*hidden/);
  });

  it('keeps one place next to the toggle, sidebar open or collapsed', () => {
    const section = stylesCss.slice(stylesCss.indexOf('/* -------- Project selector'));
    const rule = section.slice(section.indexOf('\n.project-select {')).split('}')[0];
    expect(rule).toMatch(/grid-column: 1 \/ -1;/);
    expect(rule).toMatch(/margin-left: calc\(var\(--toggle-x\) \+ 30px\);/);
    expect(section).not.toMatch(/data-sidebar="collapsed"\][^{]*\.project-select \{[^}]*margin-left/);
    // Beside an open sidebar it stops before the Sessions and Files switch.
    expect(rule).toMatch(/[^-]width: calc\(var\(--sidebar-w\) - var\(--toggle-x\)/);
  });

  it('keeps the selector and its menu one width, whatever they list', () => {
    const section = stylesCss.slice(stylesCss.indexOf('/* -------- Project selector'));
    const body = (selector: string) => section.slice(section.indexOf(`\n${selector} {`)).split('}')[0];
    // A width, not a limit: the text inside no longer sets it.
    expect(body('.project-select')).not.toContain('max-width');
    expect(body('.project-select-chevron')).toContain('margin-left: auto;');
    expect(body('.project-menu')).toMatch(/[^-]width: calc\(var\(--sidebar-w\) - 20px\);/);
    // Collapsing the sidebar moves the menu but does not resize it.
    expect(body('.app[data-sidebar="collapsed"] .project-menu')).not.toContain('width');
  });

  it('offers every project, then each one, then adding another', () => {
    const { api, page, button, items, checked } = harness([build, familiars]);
    api.openProjectMenu();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(items().map((entry) => [entry.getAttribute('role'), entry.text('project-menu-name')])).toEqual([
      ['menuitemcheckbox', 'All projects'],
      ['menuitemcheckbox', 'psyche-build'],
      ['menuitemcheckbox', 'familiars'],
      ['menuitem', 'Add project…'],
    ]);
    expect(checked()).toEqual(['All projects']);
    expect(items()[3].text('project-menu-key')).toBe('⌘O');
    expect(page.activeElement).toBe(items()[0]);
  });

  it('has nothing to narrow with one project open', async () => {
    const { api, menu, items, item, checked, settings } = harness([build]);
    api.openProjectMenu();
    expect(items()).toHaveLength(2);
    expect(checked()).toEqual(['psyche-build']);
    await item('psyche-build').click();
    expect(menu.hidden).toBe(true);
    expect(settings.projectFilter).toEqual([]);
  });

  it('marks each project in its own colour, with its glyph or its first letter', () => {
    const { api, items } = harness([build, familiars]);
    api.openProjectMenu();
    expect(items()[1].text('project-menu-mark')).toBe('P');
    expect(items()[2].text('project-menu-mark')).toBe('✦');
    expect(items()[1].properties.get('--project-accent-rgb')).toBe('rgb-build');
  });

  it('adds the parent folder only when two projects share a name', () => {
    const { api, items } = harness([build, familiars, { id: 'fork', name: 'familiars', root: '/code/forks/familiars' }]);
    api.openProjectMenu();
    expect(items().map((item) => item.text('project-menu-hint'))).toEqual([undefined, undefined, 'opencoven', 'forks', undefined]);
    expect(items()[3].title).toBe('/code/forks/familiars');
  });

  it('ticks any number of projects and stays open', async () => {
    const { api, menu, item, checked, settings, setActiveProject } = harness([build, familiars, coven]);
    api.openProjectMenu();
    await item('psyche-build').click();
    expect(checked()).toEqual(['psyche-build']);
    await item('coven').click();
    expect(checked()).toEqual(['psyche-build', 'coven']);
    expect(settings.projectFilter).toEqual([build.root, coven.root]);
    expect(menu.hidden).toBe(false);
    // The project on the canvas stayed in the choice, so nothing moved.
    expect(setActiveProject).not.toHaveBeenCalled();
  });

  it('is back to every project once none, or all, are ticked', async () => {
    const { api, item, checked, settings } = harness([build, familiars], 'build', [build.root]);
    api.openProjectMenu();
    expect(checked()).toEqual(['psyche-build']);
    await item('psyche-build').click();
    expect(checked()).toEqual(['All projects']);
    await item('psyche-build').click();
    await item('familiars').click();
    expect(checked()).toEqual(['All projects']);
    await item('familiars').click();
    await item('All projects').click();
    expect(settings.projectFilter).toEqual([]);
  });

  it('brings up a project that is listed when the one on the canvas is left out', async () => {
    const { api, item, settings, setActiveProject } = harness([build, familiars, coven], 'build', [build.root, coven.root]);
    api.openProjectMenu();
    await item('psyche-build').click();
    // Without the terminal taking focus, which would close the menu.
    expect(setActiveProject).toHaveBeenCalledExactlyOnceWith('coven', { focusTerminal: false });
    expect(settings.projectFilter).toEqual([coven.root]);
  });

  it('keeps the list as it is when the canvas cannot leave its project', async () => {
    const { api, item, checked, settings, setActiveProject } = harness([build, familiars, coven], 'build', [build.root, coven.root]);
    setActiveProject.mockResolvedValue(false);
    api.openProjectMenu();
    await item('psyche-build').click();
    expect(setActiveProject).toHaveBeenCalledTimes(1);
    expect(settings.projectFilter).toEqual([build.root, coven.root]);
    expect(checked()).toEqual(['psyche-build', 'coven']);
  });

  it('applies quick ticks one after the other', async () => {
    const { api, item, settings } = harness([build, familiars, coven]);
    api.openProjectMenu();
    await Promise.all([item('familiars').click(), item('coven').click()]);
    expect(settings.projectFilter).toEqual([familiars.root, coven.root]);
  });

  it('goes to one project alone with Only, and hands focus back', async () => {
    const { api, page, button, menu, only, settings, setActiveProject } = harness([build, familiars, coven], 'build', [build.root, coven.root]);
    api.openProjectMenu();
    await only('familiars').click();
    expect(menu.hidden).toBe(true);
    expect(page.activeElement).toBe(button);
    expect(setActiveProject).toHaveBeenCalledExactlyOnceWith('glyphed');
    expect(settings.projectFilter).toEqual([familiars.root]);
  });

  it('adds another project from the last entry', () => {
    const { api, menu, items, openAddProject } = harness([build]);
    api.openProjectMenu();
    items()[1].click();
    expect(menu.hidden).toBe(true);
    expect(openAddProject).toHaveBeenCalledTimes(1);
  });

  it('goes straight to adding a project when none is open', () => {
    const { api, menu, openAddProject } = harness([]);
    api.toggleProjectMenu();
    expect(menu.hidden).toBe(true);
    expect(openAddProject).toHaveBeenCalledTimes(1);
  });

  it('cannot pick a project that is closing', () => {
    const { api, item, only, close } = harness([build, { ...familiars, closing: true }]);
    api.openProjectMenu();
    expect([item('familiars').disabled, only('familiars').disabled, close('familiars').disabled]).toEqual([true, true, true]);
  });

  it('moves with the arrow keys, skips closing projects, and closes on Escape', () => {
    const { api, page, button, menu, items, press } = harness([build, { ...familiars, closing: true }]);
    api.openProjectMenu();
    const [first, second, , last] = items();
    press('ArrowDown');
    expect(page.activeElement).toBe(second);
    press('ArrowDown');
    expect(page.activeElement).toBe(last);
    press('ArrowDown');
    expect(page.activeElement).toBe(first);
    press('ArrowUp');
    expect(page.activeElement).toBe(last);
    press('Home');
    expect(page.activeElement).toBe(first);
    press('End');
    expect(page.activeElement).toBe(last);
    expect(press('a').handled).toBe(false);
    const escape = press('Escape');
    expect(escape.handled).toBe(true);
    expect(escape.event.stopPropagation).toHaveBeenCalled();
    expect(menu.hidden).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(page.activeElement).toBe(button);
    expect(press('ArrowDown').handled).toBe(false);
  });

  it('reaches Only and Close with the right arrow and comes back with the left', () => {
    const { api, page, item, items, only, close, press } = harness([build, familiars]);
    api.openProjectMenu();
    expect(press('ArrowRight').handled).toBe(false);
    press('ArrowDown');
    expect(press('ArrowRight').handled).toBe(true);
    expect(page.activeElement).toBe(only('psyche-build'));
    expect(press('ArrowRight').handled).toBe(true);
    expect(page.activeElement).toBe(close('psyche-build'));
    expect(press('ArrowRight').handled).toBe(false);
    press('ArrowLeft');
    expect(page.activeElement).toBe(only('psyche-build'));
    press('ArrowDown');
    expect(page.activeElement).toBe(item('familiars'));
    expect(press('ArrowLeft').handled).toBe(false);
    press('ArrowRight');
    press('ArrowLeft');
    expect(page.activeElement).toBe(item('familiars'));
    press('End');
    expect(page.activeElement).toBe(items().at(-1));
  });

  it('shows Only as an icon that still says what it does', () => {
    const { api, only } = harness([build, coven]);
    api.openProjectMenu();
    expect(only('coven').textContent).toBe('');
    expect(only('coven').title).toBe('Show only this project');
    expect(stylesCss).toMatch(/\n\.project-menu-only::before \{[^}]*mask: var\(--project-only\)/);
  });

  it('closes any project once its button has been held, and stays open for the next', async () => {
    const { api, page, menu, item, items, close, says, hold, removeProject, showStatusError } = harness([build, familiars, coven]);
    api.openProjectMenu();
    expect(close('familiars').getAttribute('aria-label')).toBe('Close familiars');
    expect(close('familiars').title).toBe('Hold to close project');
    await hold('familiars', holdMs - 1);
    expect(close('familiars').className).toContain('is-holding');
    expect(says('familiars')).toBe('Hold to close');
    expect(removeProject).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Without the terminal taking focus, which would close the menu.
    expect(removeProject).toHaveBeenCalledExactlyOnceWith('glyphed', { focusTerminal: false });
    expect(items().map((entry) => entry.text('project-menu-name'))).toEqual(['All projects', 'psyche-build', 'coven', 'Add project…']);
    expect(menu.hidden).toBe(false);
    expect(page.activeElement).toBe(item('coven'));
    expect(showStatusError).not.toHaveBeenCalled();
  });

  it.each(['pointerup', 'pointercancel', 'pointerleave', 'blur'])('closes nothing when the hold ends early with %s', async (end) => {
    const { api, close, hold, removeProject } = harness([build, coven]);
    api.openProjectMenu();
    await hold('coven', holdMs - 1);
    close('coven').fire(end);
    expect(close('coven').className).not.toContain('is-holding');
    await vi.advanceTimersByTimeAsync(holdMs * 3);
    expect(removeProject).not.toHaveBeenCalled();
    // Two short presses do not add up to a hold.
    await hold('coven', holdMs - 1);
    expect(removeProject).not.toHaveBeenCalled();
  });

  it('answers a short press with what to do, until the pointer leaves', async () => {
    const { api, close, says, removeProject } = harness([build, coven]);
    api.openProjectMenu();
    const button = close('coven');
    button.fire('pointerdown', { button: 0 });
    button.fire('pointerup');
    button.click();
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(button.className).toContain('is-open');
    expect(says('coven')).toBe('Hold to close');
    button.fire('pointerleave');
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(button.className).toBe('project-menu-close');
    expect(removeProject).not.toHaveBeenCalled();
  });

  it('ignores the other mouse buttons and a Control-click', async () => {
    const { api, close, removeProject } = harness([build, coven]);
    api.openProjectMenu();
    close('coven').fire('pointerdown', { button: 2 });
    close('coven').fire('pointerdown', { button: 0, ctrlKey: true });
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(removeProject).not.toHaveBeenCalled();
  });

  it.each(['Enter', ' '])('closes with the %j key held, whose repeats do not restart it', async (key) => {
    const { api, close, removeProject } = harness([build, coven]);
    api.openProjectMenu();
    const button = close('coven');
    button.focus();
    // The key's own click would count as a press by assistive technology.
    expect(button.fire('keydown', { key, repeat: false }).preventDefault).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(holdMs / 2);
    button.fire('keyup', { key });
    // Still down from before: only a new press starts a hold.
    button.fire('keydown', { key, repeat: true });
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(removeProject).not.toHaveBeenCalled();
    button.fire('keydown', { key, repeat: false });
    await vi.advanceTimersByTimeAsync(holdMs / 2);
    expect(button.fire('keydown', { key, repeat: true }).preventDefault).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(holdMs / 2);
    expect(removeProject).toHaveBeenCalledTimes(1);
  });

  it('says how many running terminals the hold stops', async () => {
    const shell = { projectId: 'build', kind: 'shell', status: 'running' };
    const { api, page, close, says, hold, removeProject } = harness([build, coven], 'build', [], [
      shell,
      { ...shell, status: 'starting' },
      // Its connection failed, but the shell behind it still runs.
      { ...shell, status: 'failed', persistentLive: true },
      { ...shell, status: 'exited' },
      { ...shell, kind: 'web' },
      { ...shell, projectId: 'coven' },
    ]);
    api.openProjectMenu();
    const button = close('psyche-build');
    await hold('psyche-build', 1);
    expect(says('psyche-build')).toBe('Stop 3 & close');
    expect(button.getAttribute('aria-label')).toBe('Stop 3 running terminals and close psyche-build');
    expect(page.activeElement).toBe(button);
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(removeProject).toHaveBeenCalledTimes(1);
  });

  it('asks assistive technology, which cannot hold, to press again', async () => {
    const { api, close, removeProject } = harness([build, coven], 'build', [], [
      { projectId: 'build', kind: 'shell', status: 'running' },
    ]);
    api.openProjectMenu();
    const button = close('psyche-build');
    button.click(0);
    expect(button.getAttribute('aria-label')).toBe('Press again to stop 1 running terminal and close psyche-build');
    // Moving away takes the question back.
    button.fire('blur');
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(button.getAttribute('aria-label')).toBe('Close psyche-build');
    button.click(0);
    expect(removeProject).not.toHaveBeenCalled();
    button.click(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(removeProject).toHaveBeenCalledTimes(1);
  });

  it('fills the button in the time the hold takes', () => {
    const section = stylesCss.slice(stylesCss.indexOf('/* -------- Project selector'));
    expect(holdMs).toBeGreaterThanOrEqual(700);
    expect(section).toMatch(new RegExp(
      `\\.project-menu-close\\.is-holding \\.project-menu-liquid-body \\{[^}]*transition: transform ${holdMs}ms linear;`,
    ));
  });

  it('closes the last project and the menu with it', async () => {
    const { api, page, button, menu, hold } = harness([build]);
    api.openProjectMenu();
    await hold('psyche-build');
    expect(menu.hidden).toBe(true);
    expect(page.activeElement).toBe(button);
  });

  it('leaves a project that could not be closed in the menu, ready to try again', async () => {
    const { api, page, item, close, hold, removeProject, showStatusError } = harness([build, coven]);
    removeProject.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('disk full'));
    api.openProjectMenu();
    await hold('coven');
    expect([item('coven').disabled, close('coven').disabled]).toEqual([false, false]);
    expect(close('coven').className).toBe('project-menu-close');
    expect(page.activeElement).toBe(item('coven'));
    // removeProject has said why.
    expect(showStatusError).not.toHaveBeenCalled();
    await hold('coven');
    expect(showStatusError).toHaveBeenCalledExactlyOnceWith('coven could not be closed: disk full');
  });

  it('moves a browser page out from under the open menu, and only then', () => {
    const { api, menu, scheduleBrowserBounds } = harness([build]);
    menu.rect = { left: 100, top: 44, right: 356, bottom: 160, width: 256, height: 116 };
    const under = { left: 300, top: 80, right: 900, bottom: 600 };
    expect(api.projectMenuCovers(under)).toBe(false);
    api.openProjectMenu();
    expect(api.projectMenuCovers(under)).toBe(true);
    expect(api.projectMenuCovers({ ...under, left: 400 })).toBe(false);
    api.closeProjectMenu();
    expect(scheduleBrowserBounds).toHaveBeenCalledTimes(2);
    expect(functionSource('visibleBrowserBounds')).toContain('if (projectMenuCovers(rect)) return null;');
  });
});

describe('New Session', () => {
  const start = (project: unknown) => {
    const createTerminalPane = vi.fn(async () => ({ id: 'shell' }));
    const openAddProject = vi.fn(async () => undefined);
    const startNewSession = Function('activeProject', 'createTerminalPane', 'openAddProject',
      `"use strict"; return (${functionSource('startNewSession')});`)(
      () => project, createTerminalPane, openAddProject,
    ) as () => Promise<unknown>;
    return { startNewSession, createTerminalPane, openAddProject };
  };

  it('starts a shell in the current project, with no menu in between', async () => {
    const { startNewSession, createTerminalPane, openAddProject } = start({ id: 'p' });
    await startNewSession();
    expect(createTerminalPane).toHaveBeenCalledTimes(1);
    expect(openAddProject).not.toHaveBeenCalled();
    expect(mainJs).toContain('onRailClick("rail-new-tab", startNewSession);');
    expect(indexHtml.match(/<button\s+id="rail-new-tab"[^>]*>/)?.[0]).not.toMatch(/aria-haspopup|aria-expanded/);
  });

  it('starts in the project whose + was pressed, once that one is in front', async () => {
    const [here, there] = [{ id: 'here' }, { id: 'there' }];
    let active = here;
    const createTerminalPane = vi.fn(async () => ({ id: 'shell', projectId: active.id }));
    const setActiveProject = vi.fn(async () => { active = there; return true; });
    const startProjectSession = Function('activeProject', 'setActiveProject', 'createTerminalPane',
      `"use strict"; return (${functionSource('startProjectSession')});`)(
      () => active, setActiveProject, createTerminalPane,
    ) as (project: unknown) => Promise<unknown>;
    await expect(startProjectSession(there)).resolves.toEqual({ id: 'shell', projectId: 'there' });
    expect(setActiveProject).toHaveBeenCalledExactlyOnceWith('there');

    // Kept back by unsaved changes, or overtaken by a switch to another project.
    setActiveProject.mockResolvedValueOnce(false);
    await expect(startProjectSession(there)).resolves.toBeNull();
    setActiveProject.mockImplementationOnce(async () => { active = here; return true; });
    await expect(startProjectSession(there)).resolves.toBeNull();
    expect(createTerminalPane).toHaveBeenCalledTimes(1);
  });

  it('asks for a project first when none is open', async () => {
    const { startNewSession, createTerminalPane, openAddProject } = start(null);
    await startNewSession();
    expect(createTerminalPane).not.toHaveBeenCalled();
    expect(openAddProject).toHaveBeenCalledTimes(1);
  });
});

describe('starting with no project', () => {
  const offer = (state: { projects: unknown[]; workspaceNotRestored?: boolean }) => {
    const openAddProject = vi.fn();
    const openAddProjectWhenEmpty = Function('state', 'openAddProject',
      `"use strict"; return (${functionSource('openAddProjectWhenEmpty')});`)(
      state, openAddProject,
    ) as () => boolean;
    return { opened: openAddProjectWhenEmpty(), openAddProject };
  };

  it('opens Add a project when the app starts with none', () => {
    const { opened, openAddProject } = offer({ projects: [] });
    expect(opened).toBe(true);
    expect(openAddProject).toHaveBeenCalledTimes(1);
  });

  it('leaves a workspace with a project as it is', () => {
    const { opened, openAddProject } = offer({ projects: [{ id: 'p' }] });
    expect(opened).toBe(false);
    expect(openAddProject).not.toHaveBeenCalled();
  });

  it('keeps the not-restored notice in view instead', () => {
    const { opened, openAddProject } = offer({ projects: [], workspaceNotRestored: true });
    expect(opened).toBe(false);
    expect(openAddProject).not.toHaveBeenCalled();
  });

  it('asks once, after boot has finished restoring the workspace', () => {
    const boot = functionSource('boot');
    const restored = boot.indexOf('state.workspaceRestorePending = false;');
    expect(restored).toBeGreaterThan(-1);
    expect(boot.indexOf('openAddProjectWhenEmpty();')).toBeGreaterThan(restored);
    expect(mainJs.match(/openAddProjectWhenEmpty\(\);/g)).toHaveLength(1);
    expect(functionSource('handleBootFailure')).not.toContain('openAddProjectWhenEmpty');
  });
});

describe('shells only', () => {
  it('offers no way to start an agent', () => {
    for (const source of [mainJs, indexHtml, stylesCss]) {
      expect(source).not.toMatch(/agent-?picker/i);
      expect(source).not.toMatch(/new-pane-/);
    }
    for (const entry of ['"/new-thread"', '"/new-psyche"', '"Open Coven CLI"', 'data-empty-action="agent"',
      'browser:shortcut-agent-pane', 'e.code === "KeyA"']) {
      expect(mainJs).not.toContain(entry);
    }
  });
});

describe('focus sets', () => {
  it('are gone from the page, its styles and the pane tree', () => {
    const paneTree = readFileSync(`${web}/panes/pane-tree.mjs`, 'utf8')
      + readFileSync(`${web}/panes/pane-entry.js`, 'utf8');
    for (const source of [mainJs, indexHtml, stylesCss, paneTree]) {
      expect(source).not.toMatch(/focus[- ]?sets?\b|activeSetId|setPicking|set-pick|is-pick(ing|ed)|pane-pick/i);
      expect(source).not.toMatch(/session-sets?\b|--set-\d|retainThreads|scopedPaneRoot|SetScope(For|Presentation)/);
    }
  });
});

describe('the projects the sidebar lists', () => {
  const projects = [build, familiars, coven];

  it('names one, the first of several, or all of them', () => {
    expect(filters.describeProjectFilter([], [])).toEqual({ name: 'Add project', more: 0 });
    expect(filters.describeProjectFilter([build], [])).toEqual({ name: 'psyche-build', more: 0 });
    expect(filters.describeProjectFilter(projects, [])).toEqual({ name: 'All projects', more: 0 });
    expect(filters.describeProjectFilter(projects, [coven.root, familiars.root])).toEqual({ name: 'familiars', more: 1 });
  });

  it('always lists the project on the canvas and forgets closed ones', () => {
    const sync = filters.syncProjectFilter;
    expect(sync(projects, [build.root], coven.root)).toEqual([build.root, coven.root]);
    expect(sync(projects, [build.root, '/gone'], build.root)).toEqual([build.root]);
    expect(sync(projects, ['/gone'], build.root)).toEqual([]);
    expect(sync([build], [build.root], build.root)).toEqual([]);
    const same = [coven.root, build.root];
    expect(sync(projects, same, build.root)).toBe(same);
    expect(filters.filterProjects(projects, ['/gone'])).toBe(projects);
  });

  it('keeps missing projects chosen when the workspace did not reopen in full', () => {
    const sync = (filter: string[], root: string) => filters.syncProjectFilter([build, coven], filter, root, { keepClosed: true });
    const kept = [familiars.root];
    expect(sync(kept, build.root)).toEqual([familiars.root, build.root]);
    const both = [familiars.root, build.root];
    expect(sync(both, build.root)).toBe(both);
    expect(sync([], build.root)).toEqual([]);
    const full = Array.from({ length: 64 }, (_, index) => `/p${index}`);
    expect(sync(full, build.root)).toHaveLength(64);
    expect(sync(full, build.root).at(-1)).toBe(build.root);
  });

  it('reads a stored choice with care', () => {
    expect(filters.parseProjectFilter(['/a', '/a', 3, '', null, '/b'])).toEqual(['/a', '/b']);
    expect(filters.parseProjectFilter('/a')).toEqual([]);
    expect(filters.parseProjectFilter(Array.from({ length: 90 }, (_, index) => `/${index}`))).toHaveLength(64);
    expect(filters.parseProjectFilter(['/'.repeat(5000)])).toEqual([]);
  });

  it('is what the list is built from, once the workspace is back', () => {
    const list = functionSource('renderSessionList');
    expect(list.indexOf('syncSidebarProjectFilter();')).toBeGreaterThan(-1);
    expect(list.indexOf('syncSidebarProjectFilter();'))
      .toBeLessThan(list.indexOf('PsycheSessions.filterProjects(state.projects, settings.projectFilter).forEach('));
    // Waits only while a restore runs: after one that did not finish, the
    // project on the canvas must still be listed.
    const sync = functionSource('syncSidebarProjectFilter');
    expect(sync).toMatch(/^function syncSidebarProjectFilter\(\) \{\s*\/\/[^\n]*\n\s*if \(state\.workspaceRestorePending\) return;/);
    expect(sync).not.toContain('isRestoringWorkspace');
    expect(sync).toContain('{ keepClosed: state.workspaceNotRestored === true }');
  });
});

describe('telling projects apart when they share a name', () => {
  const work = { name: 'psyche-build', root: '/Users/sam/work/psyche-build' };
  const code = { name: 'psyche-build', root: '/Users/sam/code/psyche-build' };
  const coven = { name: 'coven', root: '/Users/sam/code/coven' };

  it('names the folder each is in, and nothing when the name is unique', () => {
    const projects = [work, code, coven];
    expect(filters.projectFolderHint(projects, work)).toBe('work');
    expect(filters.projectFolderHint(projects, code)).toBe('code');
    expect(filters.projectFolderHint(projects, coven)).toBe('');
    expect(filters.projectFolderHint([work], work)).toBe('');
  });

  it('shows that folder in the sidebar, the title bar and the menu', () => {
    expect(mainJs).toContain('hint: PsycheSessions.projectFolderHint(state.projects, project),');
    expect(functionSource('projectMenuHint')).toContain('PsycheSessions.projectFolderHint(state.projects, project)');
    const elements: Record<string, any> = {};
    const node = () => ({ textContent: '', hidden: false, children: [] as any[], appendChild(child: any) { this.children.push(child); }, setAttribute() {}, removeAttribute() {} });
    for (const id of ['titlebar-title-project', 'titlebar-title-branch', 'project-select-name', 'project-select-filter', 'project-select-more', 'project-select-branch', 'project-select']) elements[id] = node();
    let active: Record<string, string> = work;
    const state = { projects: [work, code, coven] };
    const render = Function(
      'document', 'activeProject', 'selectedWorktree', 'state', 'settings', 'PsycheSessions',
      `"use strict"; return (${functionSource('renderWorkspaceTitle')});`,
    )(
      { getElementById: (id: string) => elements[id] ?? null, createElement: () => node() },
      () => active, () => ({ branch: 'main' }), state, { projectFilter: [] }, filters,
    ) as () => void;
    render();
    expect(elements['titlebar-title-project'].textContent).toBe('psyche-build');
    expect(elements['titlebar-title-project'].children.map((child: any) => [child.className, child.textContent]))
      .toEqual([['titlebar-title-hint', 'work']]);
    active = coven;
    elements['titlebar-title-project'].children = [];
    render();
    expect(elements['titlebar-title-project'].children).toEqual([]);
  });
});

describe('long names on a narrow window', () => {
  const rule = (selector: string) => {
    const start = stylesCss.indexOf(`\n${selector} {`);
    expect(start, selector).toBeGreaterThan(-1);
    return stylesCss.slice(start, stylesCss.indexOf('}', start));
  };

  it('keeps Only and Close clear of a project\'s folder hint in the menu', () => {
    expect(stylesCss).toMatch(/\.project-menu-row:hover \.project-menu-item > :last-child,\n\.project-menu-row:focus-within \.project-menu-item > :last-child \{ margin-right: 52px; \}/);
    expect(stylesCss).not.toMatch(/\.project-menu-row:hover \.project-menu-name/);
  });

  it('lets the branch give way before the session name in a pane header', () => {
    const title = stylesCss.slice(stylesCss.lastIndexOf('\n.terminal-pane-title {'));
    expect(title.slice(0, title.indexOf('}'))).toMatch(/flex: none;\s*max-width: 60%;/);
    expect(rule('.terminal-pane-meta')).toMatch(/flex: 0 4 auto;\s*min-width: 0;/);
  });

  it('keeps the agent whole on a session row and shortens only the branch', () => {
    expect(stylesCss).toContain('.session-row-detail { flex: none; max-width: 66%; }');
    expect(rule('.session-row-branch')).toMatch(/flex: 0 1 auto;/);
  });

  it('never shortens a lost connection\'s state; the branch gives way instead', () => {
    // Beside the Retry badge, 66% of the line cut "disconnected" to "disconnec…".
    const cap = stylesCss.indexOf('.session-row-detail { flex: none; max-width: 66%; }');
    const uncap = stylesCss.indexOf('.session-row.status-disconnected .session-row-detail { max-width: none; }');
    expect(uncap).toBeGreaterThan(cap);
  });

  it('gives the folder hint a muted place after the project name', () => {
    expect(stylesCss).toContain('.session-project-name.has-hint { flex: 0 1 auto; }');
    expect(rule('.session-project-hint')).toMatch(/color: var\(--muted\);/);
    // Lowercase, as the menu shows it, so it does not read as part of the name.
    expect(rule('.session-project-hint')).toMatch(/text-transform: none;/);
    expect(rule('.titlebar-title-hint')).toMatch(/color: var\(--muted\);/);
  });
});
