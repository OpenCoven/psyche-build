import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  createAddProjectController,
  displayPath,
  looksLikePath,
  parseRepository,
  type ProjectSelection,
} from '../native/desktop/psyche-build-tauri/web/workspace/add-project.mjs';

const web = 'native/desktop/psyche-build-tauri/web';
const mainJs = readFileSync(`${web}/main.js`, 'utf8');
const indexHtml = readFileSync(`${web}/index.html`, 'utf8');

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

describe('reading a repository from what was pasted', () => {
  it.each([
    'OpenCoven/psyche-build',
    '  OpenCoven/psyche-build  ',
    'OpenCoven/psyche-build.git',
    'github.com/OpenCoven/psyche-build',
    'www.github.com/OpenCoven/psyche-build/',
    'http://github.com/OpenCoven/psyche-build',
    'https://github.com/OpenCoven/psyche-build',
    'https://GitHub.com/OpenCoven/psyche-build.git',
    'https://someone@github.com/OpenCoven/psyche-build.git',
    'https://github.com/OpenCoven/psyche-build/tree/main/src',
    'https://github.com/OpenCoven/psyche-build/pull/12#discussion_r1',
    'https://github.com/OpenCoven/psyche-build?tab=readme-ov-file',
    '<https://github.com/OpenCoven/psyche-build>',
    'git clone https://github.com/OpenCoven/psyche-build.git',
    'gh repo clone OpenCoven/psyche-build -- --depth 1',
  ])('reads %s', (text) => {
    expect(parseRepository(text)).toEqual({ owner: 'OpenCoven', name: 'psyche-build', ssh: false });
  });

  it.each([
    'git@github.com:OpenCoven/psyche-build.git',
    'ssh://git@github.com/OpenCoven/psyche-build.git',
    'git clone git@github.com:OpenCoven/psyche-build.git my-copy',
  ])('remembers that %s is an SSH address', (text) => {
    expect(parseRepository(text)).toEqual({ owner: 'OpenCoven', name: 'psyche-build', ssh: true });
  });

  it.each([
    '', '   ', 'psyche-build', 'two words', 'a/b/c', 'https://github.com/OpenCoven', 'https://gitlab.com/a/b',
    'git@gitlab.com:a/b.git', 'https://github.com.evil.test/a/b', 'https://evil.test/github.com/a/b',
    '-x/repo', 'owner/..', 'owner/.', 'owner/.git', 'owner/na me', 'owner/$(id)', '--upload-pack=x/y',
    'https://github.com/--upload-pack=x/y',
  ])('turns away %j', (text) => {
    expect(parseRepository(text)).toBeNull();
  });

  it('tells a folder path from a repository', () => {
    for (const path of ['/Users/sam/code', '~/code', '~', './here', '../there', 'C:\\code']) {
      expect(looksLikePath(path)).toBe(true);
    }
    for (const other of ['org/repo', 'https://github.com/org/repo', 'git@github.com:org/repo', '']) {
      expect(looksLikePath(other)).toBe(false);
    }
  });

  it('shortens only paths inside the home folder', () => {
    expect(displayPath('/Users/sam/code', '/Users/sam')).toBe('~/code');
    expect(displayPath('/Users/sam', '/Users/sam')).toBe('~');
    expect(displayPath('/Users/samantha/code', '/Users/sam')).toBe('/Users/samantha/code');
    expect(displayPath('/srv/code', '')).toBe('/srv/code');
  });
});

class FakeElement {
  hidden = false;
  disabled = false;
  value: unknown = '';
  textContent = '';
  open = false;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classes = new Set<string>();
  classList = { toggle: (name: string, on: boolean) => { if (on) this.classes.add(name); else this.classes.delete(name); } };
  listeners = new Map<string, ((event: any) => unknown)[]>();
  constructor(private readonly page: { focused: FakeElement | null }) {}
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); if (name === 'value') this.value = undefined; }
  addEventListener(name: string, run: (event: any) => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), run]);
  }
  focus() { this.page.focused = this; }
  showModal() { this.open = true; }
  close() { this.open = false; this.emit('close'); }
  emit(name: string, event: Record<string, unknown> = {}) {
    const sent = { target: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...event };
    for (const run of this.listeners.get(name) ?? []) run(sent);
    return sent;
  }
}

const opened = (root: string): ProjectSelection => ({ root, needsGit: false, holdsProjects: false });
const settle = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };

function dialog(overrides: Record<string, unknown> = {}) {
  const page = { focused: null as FakeElement | null };
  const names = ['dialog', 'form', 'close', 'start', 'source', 'submit', 'error', 'folder', 'cloning', 'cloningName',
    'cloningPath', 'progress', 'cancel', 'git', 'gitTitle', 'gitText', 'gitBack', 'gitConfirm'] as const;
  const el = Object.fromEntries(names.map((name) => [name, new FakeElement(page)])) as Record<typeof names[number], FakeElement>;
  const actions = {
    openFolder: vi.fn(async (_path?: string): Promise<ProjectSelection | null> => opened('/code/app')),
    setUpGit: vi.fn(async (root: string) => root),
    pickLocation: vi.fn(async (): Promise<string | null> => '/code'),
    clone: vi.fn(async (): Promise<any> => ({ status: 'cloned', root: '/code/widget' })),
    cancelClone: vi.fn(async () => undefined),
    admit: vi.fn(async (root: string): Promise<unknown> => ({ root })),
    blocked: vi.fn(() => ''),
    notify: vi.fn(),
    display: (path: string) => path,
    ...overrides,
  };
  const onVisibilityChange = vi.fn();
  const controller = createAddProjectController({ elements: el, actions, onVisibilityChange });
  const type = (text: string) => { el.source.value = text; el.source.emit('input'); };
  const submit = async (text: string) => { type(text); el.form.emit('submit'); await settle(); };
  return { el, page, actions, controller, onVisibilityChange, type, submit };
}

describe('the add-project dialog', () => {
  it('opens ready to type, and moves browser pages out of its way', () => {
    const { el, page, controller, onVisibilityChange } = dialog();
    controller.open();
    expect(controller.isOpen()).toBe(true);
    expect(page.focused).toBe(el.source);
    expect(el.submit.hidden).toBe(true);
    expect(onVisibilityChange).toHaveBeenCalledTimes(1);
    el.close.emit('click');
    expect(controller.isOpen()).toBe(false);
    expect(onVisibilityChange).toHaveBeenCalledTimes(2);
  });

  it('asks where to save a GitHub project before copying it', async () => {
    const order: string[] = [];
    const { el, actions, controller, submit } = dialog({
      pickLocation: vi.fn(async () => { order.push('location'); return '/code/'; }),
      clone: vi.fn(async () => { order.push('clone'); return { status: 'cloned', root: '/code/widget' }; }),
    });
    controller.open();
    await submit('https://github.com/OpenCoven/widget');
    expect(order).toEqual(['location', 'clone']);
    expect(actions.clone).toHaveBeenCalledExactlyOnceWith({ owner: 'OpenCoven', name: 'widget', ssh: false });
    expect(el.cloningPath.textContent).toBe('/code/widget');
    expect(actions.admit).toHaveBeenCalledExactlyOnceWith('/code/widget');
    expect(actions.notify).toHaveBeenCalledExactlyOnceWith('OpenCoven/widget is ready');
    expect(controller.isOpen()).toBe(false);
  });

  it('copies nothing when no location is chosen', async () => {
    const { el, page, actions, controller, submit } = dialog({ pickLocation: vi.fn(async () => null) });
    controller.open();
    await submit('OpenCoven/widget');
    expect(actions.clone).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(true);
    expect(el.start.hidden).toBe(false);
    expect(el.source.value).toBe('OpenCoven/widget');
    expect(page.focused).toBe(el.source);
  });

  it('says when the project was already there', async () => {
    const { actions, controller, submit } = dialog({
      clone: vi.fn(async () => ({ status: 'existing', root: '/code/widget' })),
    });
    controller.open();
    await submit('OpenCoven/widget');
    expect(actions.admit).toHaveBeenCalledWith('/code/widget');
    expect(actions.notify).toHaveBeenCalledWith('OpenCoven/widget was already there, so it’s open now');
  });

  it('shows progress and stays open until the copy ends or Cancel is pressed', async () => {
    let finish!: (value: unknown) => void;
    const { el, actions, controller, submit } = dialog({
      clone: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
    });
    controller.open();
    controller.progress(10);
    expect(el.progress.value).not.toBe(10);
    await submit('OpenCoven/widget');
    expect(el.cloning.hidden).toBe(false);
    expect(el.close.hidden).toBe(true);
    controller.progress(42);
    expect(el.progress.value).toBe(42);

    expect(el.dialog.emit('cancel').preventDefault).toHaveBeenCalled();
    el.dialog.emit('keydown', { key: 'Escape' });
    el.dialog.emit('pointerdown');
    expect(controller.isOpen()).toBe(true);
    expect(actions.cancelClone).not.toHaveBeenCalled();

    el.cancel.emit('click');
    expect(actions.cancelClone).toHaveBeenCalledTimes(1);
    expect(el.cancel.disabled).toBe(true);
    finish({ status: 'cancelled', root: null });
    await settle();
    expect(el.start.hidden).toBe(false);
    expect(el.source.value).toBe('OpenCoven/widget');
    expect(actions.admit).not.toHaveBeenCalled();
  });

  it('explains a failure, keeps what was typed, and lets the next try through', async () => {
    const clone = vi.fn().mockRejectedValueOnce('Couldn’t reach GitHub.').mockResolvedValueOnce({ status: 'cloned', root: '/code/widget' });
    const { el, actions, controller, submit } = dialog({ clone });
    controller.open();
    await submit('OpenCoven/widget');
    expect(el.error).toMatchObject({ hidden: false, textContent: 'Couldn’t reach GitHub.' });
    expect(el.source.value).toBe('OpenCoven/widget');
    expect(el.source.disabled).toBe(false);
    await submit('OpenCoven/widget');
    expect(actions.admit).toHaveBeenCalledTimes(1);
  });

  it('corrects something that is not a repository without asking for a location', async () => {
    const { el, actions, controller, submit, type } = dialog();
    controller.open();
    await submit('widget');
    expect(el.error.textContent).toContain('org/repo');
    expect(actions.pickLocation).not.toHaveBeenCalled();
    type('OpenCoven/widget');
    expect(el.error.hidden).toBe(true);
  });

  it('opens a folder that has Git straight away', async () => {
    const { el, actions, controller } = dialog();
    controller.open();
    el.folder.emit('click');
    await settle();
    expect(actions.admit).toHaveBeenCalledExactlyOnceWith('/code/app');
    expect(actions.setUpGit).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(false);
  });

  it('starts the folder dialog at a typed path', async () => {
    const { el, actions, controller, submit, type } = dialog({ openFolder: vi.fn(async () => null) });
    controller.open();
    type('~/code/app');
    expect(el.submit.textContent).toBe('Find folder…');
    await submit('~/code/app');
    expect(actions.openFolder).toHaveBeenCalledExactlyOnceWith('~/code/app');
    expect(controller.isOpen()).toBe(true);
  });

  it('will not open a folder without Git until Git is set up', async () => {
    const { el, page, actions, controller } = dialog({
      openFolder: vi.fn(async () => ({ root: '/code/notes', needsGit: true, holdsProjects: false })),
    });
    controller.open();
    el.folder.emit('click');
    await settle();
    expect(actions.admit).not.toHaveBeenCalled();
    expect(el.gitTitle.textContent).toBe('Set up Git in “notes”?');
    expect(page.focused).toBe(el.gitConfirm);

    el.gitBack.emit('click');
    expect(el.start.hidden).toBe(false);
    expect(actions.setUpGit).not.toHaveBeenCalled();

    el.folder.emit('click');
    await settle();
    el.gitConfirm.emit('click');
    await settle();
    expect(actions.setUpGit).toHaveBeenCalledExactlyOnceWith('/code/notes');
    expect(actions.admit).toHaveBeenCalledExactlyOnceWith('/code/notes');
    expect(actions.notify).toHaveBeenCalledWith('Git is set up in notes');
  });

  it('keeps the folder out of the workspace when Git could not be set up', async () => {
    const { el, actions, controller } = dialog({
      openFolder: vi.fn(async () => ({ root: '/code/notes', needsGit: true, holdsProjects: false })),
      setUpGit: vi.fn(async () => { throw 'You can’t change files in this folder.'; }),
    });
    controller.open();
    el.folder.emit('click');
    await settle();
    el.gitConfirm.emit('click');
    await settle();
    expect(actions.admit).not.toHaveBeenCalled();
    expect(el.error.textContent).toBe('You can’t change files in this folder.');
  });

  it('steers away from setting up Git around other projects', async () => {
    const openFolder = vi.fn()
      .mockResolvedValueOnce({ root: '/code', needsGit: true, holdsProjects: true })
      .mockResolvedValueOnce(opened('/code/app'));
    const { el, page, actions, controller } = dialog({ openFolder });
    controller.open();
    el.folder.emit('click');
    await settle();
    expect(el.gitTitle.textContent).toBe('“code” holds other projects');
    expect(page.focused).toBe(el.gitBack);
    expect(el.gitBack.classes.has('primary')).toBe(true);
    expect(el.gitConfirm.classes.has('primary')).toBe(false);
    el.gitBack.emit('click');
    await settle();
    expect(openFolder).toHaveBeenLastCalledWith('/code');
    expect(actions.setUpGit).not.toHaveBeenCalled();
    expect(actions.admit).toHaveBeenCalledExactlyOnceWith('/code/app');
  });

  it('waits for an open folder dialog instead of stacking or abandoning it', async () => {
    let pick!: (value: ProjectSelection | null) => void;
    const openFolder = vi.fn(() => new Promise<ProjectSelection | null>((resolve) => { pick = resolve; }));
    const { el, actions, controller } = dialog({ openFolder });
    controller.open();
    el.dialog.emit('keydown', { key: 'o', metaKey: true });
    el.folder.emit('click');
    el.close.emit('click');
    el.dialog.emit('keydown', { key: 'Escape' });
    expect(openFolder).toHaveBeenCalledTimes(1);
    expect(controller.isOpen()).toBe(true);
    pick(opened('/code/app'));
    await settle();
    expect(actions.admit).toHaveBeenCalledTimes(1);
  });

  it('keeps its keys to itself', () => {
    const { el, controller } = dialog();
    controller.open();
    expect(el.dialog.emit('keydown', { key: 't', metaKey: true }).stopPropagation).toHaveBeenCalled();
    expect(functionSource('visibleBrowserBounds')).toContain('if (addProjectDialog && addProjectDialog.open) return null;');
    expect(mainJs).toMatch(/if \(addProjectController\.isOpen\(\)\) return;\s*routeGlobalShortcut\(e\);/);
  });

  it('says so up front when no more projects fit', () => {
    const { el, page, controller } = dialog({ blocked: () => 'You have 5 projects open.' });
    controller.open();
    expect(el.error.textContent).toBe('You have 5 projects open.');
    expect(el.folder.disabled).toBe(true);
    expect(page.focused).toBe(el.close);
    el.dialog.emit('keydown', { key: 'Escape' });
    expect(controller.isOpen()).toBe(false);
  });

  it('has every part the page wires up', () => {
    const wiring = mainJs.slice(mainJs.indexOf('createAddProjectController({'), mainJs.indexOf('openFolder: pickProjectFolder'));
    const ids = [...wiring.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]);
    expect(ids).toHaveLength(18);
    for (const id of ids) expect(indexHtml.split(`id="${id}"`)).toHaveLength(2);
  });
});

describe('where folder dialogs start', () => {
  const picker = (settings: Record<string, string>) => {
    const invoke = vi.fn(async () => null);
    const api = Function('settings', 'state', 'invoke', `"use strict";
      ${['projectsStart', 'pickProjectFolder', 'pickProjectsLocation'].map(functionSource).join('\n')}
      return { pickProjectFolder, pickProjectsLocation };`)(
      { projectsLocation: '', lastProjectsLocation: '', ...settings },
      { env: { home: '/Users/sam', main_document: 3 } },
      invoke,
    ) as { pickProjectFolder: (path?: string) => Promise<unknown>; pickProjectsLocation: () => Promise<unknown> };
    return { ...api, invoke };
  };

  it.each([
    [{}, '/Users/sam'],
    [{ lastProjectsLocation: '/Users/sam/code' }, '/Users/sam/code'],
    [{ projectsLocation: '/Users/sam/Documents/GitHub', lastProjectsLocation: '/Users/sam/code' }, '/Users/sam/Documents/GitHub'],
  ])('with %j starts in %s', async (settings, start) => {
    const { pickProjectFolder, pickProjectsLocation, invoke } = picker(settings);
    await pickProjectFolder();
    await pickProjectsLocation();
    expect(invoke.mock.calls).toEqual([
      ['native_project_open', { defaultPath: start, document: 3 }],
      ['native_project_location', { defaultPath: start, document: 3 }],
    ]);
  });

  it('starts at a typed path, reading ~ as the home folder', async () => {
    const { pickProjectFolder, invoke } = picker({ projectsLocation: '/elsewhere' });
    await pickProjectFolder('~/code');
    await pickProjectFolder('/srv/~code');
    expect(invoke.mock.calls.map((call: any[]) => call[1].defaultPath)).toEqual(['/Users/sam/code', '/srv/~code']);
  });
});

describe('a newly added project', () => {
  const start = (threads: object[], project: object | null, active = project) => {
    const createTerminalPane = vi.fn(async () => undefined);
    const run = Function('admitProject', 'activeProject', 'state', 'createTerminalPane',
      `"use strict"; return (${functionSource('startAddedProject')});`)(
      async () => project, () => active, { threads }, createTerminalPane,
    ) as (root: string) => Promise<unknown>;
    return { run, createTerminalPane };
  };

  it('opens with a session already running', async () => {
    const project = { id: 'new' };
    const { run, createTerminalPane } = start([{ projectId: 'other' }], project);
    await expect(run('/code/new')).resolves.toBe(project);
    expect(createTerminalPane).toHaveBeenCalledTimes(1);
  });

  it('adds none to a project that already has one, or that did not open', async () => {
    const again = start([{ projectId: 'new' }], { id: 'new' });
    await again.run('/code/new');
    expect(again.createTerminalPane).not.toHaveBeenCalled();
    const refused = start([], null, { id: 'other' } as any);
    await refused.run('/code/new');
    expect(refused.createTerminalPane).not.toHaveBeenCalled();
  });

  it('numbers sessions within their project, reusing a free number', () => {
    const state = { threads: [] as object[] };
    const next = Function('state', `"use strict"; return (${functionSource('nextSessionName')});`)(state) as (project: object) => string;
    expect(next({ id: 'a' })).toBe('session 1');
    state.threads.push({ projectId: 'a', name: 'session 1' }, { projectId: 'b', name: 'session 2' }, { projectId: 'a', name: 'session 3' });
    expect(next({ id: 'a' })).toBe('session 2');
    expect(next({ id: 'b' })).toBe('session 1');
    expect(functionSource('spawnShellThread')).toContain('name: nextSessionName(project)');
  });
});
