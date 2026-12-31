import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { readShellFunction } from './tauriMainHarness';

const web = join(process.cwd(), 'native/desktop/psyche-build-tauri/web');
const mainJs = readFileSync(join(web, 'main.js'), 'utf8');
const sessions = await import(pathToFileURL(join(web, 'sessions/session-entry.js')).href);
const workspaceModel = await import(pathToFileURL(join(web, 'workspace/workspace-model.mjs')).href);
const { programTitle, modelTitle, savedNameSource } = sessions;
const functionSource = (name: string) => readShellFunction(mainJs, name);

const place = { names: ['psyche-build', 'feature-login', 'main'] };

describe('titles set by a program', () => {
  it.each([
    ['✳ Fix login redirect', 'Fix login redirect'],
    ['⠂ Fix login redirect', 'Fix login redirect'],
    ['Fix login redirect - Claude Code', 'Fix login redirect'],
    ['OC | Fix login redirect', 'Fix login redirect'],
    ['"Fix login redirect"', 'Fix login redirect'],
    ['Überprüfe die Anmeldung', 'Überprüfe die Anmeldung'],
    ['ログインを直す', 'ログインを直す'],
    ['Plan: tests / docs', 'Plan: tests / docs'],
  ])('keeps the topic in %j', (raw, title) => {
    expect(programTitle(raw, place)).toBe(title);
  });

  it.each([
    '', '   ', null, 42, '✳', '...',
    // The agent, its state or where it runs is not a topic.
    'Claude Code', '✳ Claude Code', 'codex', 'OpenCode', 'π - psyche-build', '⠋ psyche-build',
    '◇  Ready (psyche-build)', '✦  Working… (feature-login)', 'Action Required', 'OC | New session',
    // Hosts and paths.
    'sams-mac.local', 'sam@sams-mac:~/work', 'sam@sams-mac', '~/work/repo', '/Users/sam/work', './run', 'C:\\work',
    // What a shell puts there: the command being run, with whatever it carries.
    'claude --model opus', 'claude "fix the login"', 'npx codex', 'zsh', '-zsh', 'sudo claude',
    'TOKEN=hunter2 claude', 'open https://example.test/?key=1', 'work --token hunter2',
  ])('ignores %j', (raw) => {
    expect(programTitle(raw, place)).toBe('');
  });

  it('is one plain line of at most 48 characters', () => {
    expect(programTitle('Fix\nlogin\r\n\tredirect', place)).toBe('Fix login redirect');
    expect(programTitle('Fix \u001b[31mlogin\u0007 \u202Eredirect\u200B', place)).toBe('Fix login redirect');
    expect(programTitle('<b>Fix</b> login', place)).toBe('<b>Fix</b> login');
    const long = programTitle('Rework the login redirect so it keeps the address that was typed', place);
    expect(long).toBe('Rework the login redirect so it keeps the…');
    expect([...programTitle('🦊'.repeat(4) + 'x'.repeat(500), place)]).toHaveLength(48);
    expect(programTitle(`Fix ${'e\u0301\u0301\u0301\u0301'.repeat(3)}`, place)).toBe(`Fix ${'é\u0301\u0301'.repeat(3)}`);
  });
});

describe('titles from a model', () => {
  it.each([
    ['Fix login redirect', 'Fix login redirect'],
    ['"Fix login redirect."\n', 'Fix login redirect'],
    ['Title: Fix login redirect', 'Fix login redirect'],
    ['**Fix login redirect**', 'Fix login redirect'],
    ['Claude Code setup', 'Claude Code setup'],
    ['I/O error handling', 'I/O error handling'],
    ['Here documents in shell parser', 'Here documents in shell parser'],
  ])('reads %j', (raw, title) => { expect(modelTitle(raw)).toBe(title); });

  it.each([
    '', null, '\n\n',
    // An answer instead of a title.
    'I need more information before I can help you with the login form on this page.',
    'Fix login\n\nHere is how I would do it',
    'I cannot help with that',
    "I'm not sure what to name this",
    "Here's a title",
    'Here you go: Fix login',
  ])('rejects %j', (raw) => { expect(modelTitle(raw)).toBe(''); });
});

describe('whether a saved name was typed', () => {
  it.each([
    [{ name: 'Fix login', nameSource: 'auto' }, 'auto'],
    [{ name: 'Fix login', nameSource: 'model' }, 'model'],
    [{ name: 'session 2', nameSource: 'manual' }, 'manual'],
    [{ name: 'session 12' }, 'auto'],
    [{ name: 'session twelve' }, 'manual'],
    [{ name: 'Codex' }, 'manual'],
    [{ name: 'my session 2' }, 'manual'],
    [{}, 'auto'],
  ])('reads %j as %s', (saved, source) => { expect(savedNameSource(saved)).toBe(source); });

  const persist = (thread: object) => Function(
    `"use strict"; return (${functionSource('persistableSession')});`,
  )()(thread);
  const session = {
    id: 'a', projectId: 'p', worktreePath: '/repo', kind: 'shell', name: 'Fix login',
    launch: { launchKind: 'shell' },
  };
  const load = (saved: object) => workspaceModel.sanitizeWorkspaceV3(JSON.parse(JSON.stringify({
    version: 3, projects: [{ id: 'p', root: '/repo' }], sessions: [saved],
  }))).sessions[0];

  it.each(['manual', 'auto', 'model'])('survives a save and a restart: %s', (nameSource) => {
    const saved = load(persist({ ...session, nameSource }));
    expect(saved).toMatchObject({ name: 'Fix login', nameSource });
    expect(workspaceModel.reconcileSessions([saved], ['a']).sessions[0].nameSource).toBe(nameSource);
  });

  it('is left out when unknown, and the session still loads', () => {
    for (const nameSource of [undefined, null, 'MANUAL', 7, { manual: true }]) {
      const saved = load({ ...persist(session), nameSource });
      expect(saved.name).toBe('Fix login');
      expect(saved).not.toHaveProperty('nameSource');
    }
  });
});

describe('naming sessions as they run', () => {
  type Thread = Record<string, unknown> & { id: string; name: string; nameSource?: string };
  function page(threads: Thread[], sessionTitles = 'device') {
    const settings = { sessionTitles };
    const invoke = vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => []);
    const renderSessionList = vi.fn();
    const syncThreadPaneMetadata = vi.fn();
    const saveWorkspaceSoon = vi.fn();
    const project = { id: 'p', name: 'psyche-build', root: '/work/psyche-build' };
    const state = { threads };
    const api = Function(
      'state', 'settings', 'invoke', 'findThread', 'findProject', 'isLiveThread', 'syncThreadPaneMetadata',
      'renderSessionList', 'saveWorkspaceSoon', 'PsycheSessions', 'scheduleShellSuggestion', 'threadLaneLabel',
      'setProjectStatus', 'statusLevel',
      `"use strict"; var sessionActivityAt = 0;
      ${['refreshSessionActivity', 'nameSession', 'nameSessionOnDevice', 'nameSessionFromPrompt', 'renameThread']
        .map(functionSource).join('\n')}
      return { refreshSessionActivity, nameSessionFromPrompt, renameThread };`,
    )(
      state, settings, invoke, (id: string) => threads.find((thread) => thread.id === id) ?? null,
      () => project, (thread: Thread) => threads.includes(thread), syncThreadPaneMetadata,
      renderSessionList, saveWorkspaceSoon, sessions, () => undefined, () => 'main', () => undefined, () => '',
    );
    const report = async (...answer: object[]) => {
      invoke.mockResolvedValueOnce(answer);
      return api.refreshSessionActivity();
    };
    return { ...api, report, invoke, settings, state, renderSessionList, saveWorkspaceSoon, syncThreadPaneMetadata };
  }
  const shell = (values: object = {}): Thread => ({
    id: 'a', projectId: 'p', worktreePath: '/work/psyche-build', kind: 'shell',
    name: 'session 1', nameSource: 'auto', ...values,
  });

  it("uses the agent's name, then the title it sets, and keeps that", async () => {
    const thread = shell();
    const { report, saveWorkspaceSoon, renderSessionList, syncThreadPaneMetadata } = page([thread]);
    await report({ id: 'a', agent: null, title: 'vim' });
    expect(thread.name).toBe('session 1');
    await report({ id: 'a', agent: 'claude', title: '✳ Claude Code' });
    expect(thread.name).toBe('Claude');
    await report({ id: 'a', agent: 'claude', title: '✳ Fix login' });
    expect(thread).toMatchObject({ name: 'Fix login', nameSource: 'auto' });
    expect(saveWorkspaceSoon).toHaveBeenCalledTimes(2);
    expect(syncThreadPaneMetadata).toHaveBeenLastCalledWith(thread);
    await report({ id: 'a', agent: 'claude', title: '✳ Claude Code' });
    await report({ id: 'a', agent: null });
    expect(thread.name).toBe('Fix login');
    renderSessionList.mockClear();
    await report({ id: 'a', agent: null });
    expect(renderSessionList).not.toHaveBeenCalled();
  });

  it('never names a session the user named, even when the title comes later', async () => {
    const thread = shell();
    const { report, renameThread } = page([thread]);
    renameThread('a', 'My work');
    await report({ id: 'a', agent: 'claude', title: 'Fix login' });
    expect(thread).toMatchObject({ name: 'My work', nameSource: 'manual' });
  });

  it('does nothing when it is off', async () => {
    const thread = shell();
    const { report, nameSessionFromPrompt, invoke } = page([thread], 'off');
    await report({ id: 'a', agent: 'claude', title: 'Fix login' });
    invoke.mockClear();
    await nameSessionFromPrompt(thread, 'Fix the login');
    expect(thread.name).toBe('session 1');
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not put Coven's name over the agent it launched", async () => {
    const thread = shell({ name: 'Codex', kind: 'coven-attach' });
    const { report } = page([thread]);
    await report({ id: 'a', agent: 'coven', title: 'psyche-build' });
    expect(thread.name).toBe('Codex');
    await report({ id: 'a', agent: 'coven', title: 'Fix login' });
    expect(thread.name).toBe('Fix login');
  });

  it('leaves a launch that needs recovery under its own name', async () => {
    const thread = shell({ name: 'Codex launch recovery', kind: 'coven-recovery', launch: { launchKind: 'coven-recovery' } });
    const { report } = page([thread]);
    await report({ id: 'a', agent: 'codex', title: 'Fix login' });
    expect(thread.name).toBe('Codex launch recovery');
  });

  it('asks a model with the prompt alone, and keeps its title over later ones', async () => {
    const thread = shell({ name: 'Claude' });
    const { nameSessionFromPrompt, report, invoke } = page([thread], 'model');
    invoke.mockResolvedValueOnce('Fix login redirect\n');
    await nameSessionFromPrompt(thread, 'The login redirect is broken');
    expect(invoke.mock.calls).toEqual([
      ['session_title_generate', { prompt: 'The login redirect is broken' }],
    ]);
    expect(thread).toMatchObject({ name: 'Fix login redirect', nameSource: 'model' });
    await report({ id: 'a', agent: 'claude', title: 'Something else' });
    expect(thread.name).toBe('Fix login redirect');
  });

  it.each(['device', 'off'])('sends no prompt when set to %s', async (setting) => {
    const thread = shell();
    const { nameSessionFromPrompt, invoke } = page([thread], setting);
    await nameSessionFromPrompt(thread, 'The login redirect is broken');
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['the user renames it', (p: ReturnType<typeof page>) => p.renameThread('a', 'Mine'), 'Mine'],
    ['the setting is turned off', (p: ReturnType<typeof page>) => { p.settings.sessionTitles = 'off'; }, 'Claude'],
    ['the session closes', (p: ReturnType<typeof page>) => { p.state.threads.length = 0; }, 'Claude'],
  ])('drops a late title when %s', async (_, happens, name) => {
    const thread = shell({ name: 'Claude' });
    const p = page([thread], 'model');
    p.invoke.mockImplementationOnce(async () => { happens(p); return 'Fix login'; });
    await p.nameSessionFromPrompt(thread, 'Fix the login');
    expect(thread.name).toBe(name);
  });

  it('keeps the name when the model fails, without passing the error on', async () => {
    const thread = shell({ name: 'Claude' });
    const { nameSessionFromPrompt, invoke } = page([thread], 'model');
    invoke.mockRejectedValueOnce(new Error('not signed in'));
    await expect(nameSessionFromPrompt(thread, 'Fix the login')).resolves.toBeUndefined();
    expect(thread).toMatchObject({ name: 'Claude', nameSource: 'auto' });
  });
});

describe('launching and duplicating', () => {
  it('starts the title without waiting for it, once Coven has the prompt', () => {
    const spawn = functionSource('spawnAgentThread');
    const titled = spawn.indexOf('nameSessionFromPrompt(reservation, userPrompt);');
    expect(titled).toBeGreaterThan(spawn.indexOf('await releaseCovenLaunchReservation(reservation);\n        setStatus(covenLaunch'));
    expect(titled).toBeLessThan(spawn.indexOf('return await acceptCovenLaunchReservation'));
    expect(spawn).not.toContain('await nameSessionFromPrompt');
  });

  it('keeps a name typed while Coven was accepting the launch', () => {
    expect(functionSource('acceptCovenLaunchReservation')).toContain(
      'if (thread.nameSource !== "manual") thread.name = options.name || thread.name;',
    );
  });

  it.each([['manual', 'manual'], ['model', 'auto'], ['auto', 'auto']])(
    'gives the copy of a session named by %s a name that is %s', (nameSource, copied) => {
      const createThread = vi.fn();
      Function('findProject', 'createThread', 'threadIsToolPane', `"use strict"; return (${functionSource('duplicateThread')});`)(
        () => null, createThread, () => false,
      )({ name: 'Mine', nameSource, status: 'running' });
      expect(createThread).toHaveBeenCalledWith(expect.objectContaining({ name: 'Mine copy', nameSource: copied }));
    },
  );
});

describe('the setting', () => {
  const load = (saved: string | null) => Function(
    'localStorage', 'SETTINGS_KEY', 'PsycheSessions', 'clampInt', 'DEFAULT_BG_OPACITY', 'DEFAULT_THEME',
    'HARD_MAX_PROJECTS', 'HARD_MAX_BROWSER_TABS_PER_PROJECT',
    `"use strict"; return (${functionSource('loadSettings')});`,
  )({ getItem: () => saved }, 'settings', sessions, (_: unknown, value: number) => value, 1, 'dark', 50, 50)().sessionTitles;

  it('names on this device unless told otherwise', () => {
    expect(['{}', null, 'not json', '{"sessionTitles":"cloud"}', '{"sessionTitles":true}'].map(load))
      .toEqual(Array(5).fill('device'));
    expect(['off', 'device'].map((value) => load(JSON.stringify({ sessionTitles: value }))))
      .toEqual(['off', 'device']);
  });

  it('cannot be set to use a model, not even by a choice saved while it was offered', () => {
    expect(load('{"sessionTitles":"model"}')).toBe('device');
  });

  it('offers no model, which nothing in the app could use yet', () => {
    const html = readFileSync(join(web, 'index.html'), 'utf8');
    const section = html.slice(html.indexOf('id="session-titles"') - 400, html.indexOf('id="session-titles"') + 900);
    expect(section).toContain('Name sessions automatically');
    const select = section.slice(section.indexOf('id="session-titles"')).split('</select>')[0];
    expect([...select.matchAll(/>([^<]+)<\/option>/g)].map((option) => option[1])).toEqual(['Off', 'On this device']);
    expect(section).toMatch(/id="session-titles-note"[^>]*>[^<]+</);
    expect(section).not.toMatch(/Use a model|Anthropic/);
    expect(section).toContain('aria-describedby="session-titles-note"');
  });
});
