import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const app = 'native/desktop/psyche-build-tauri';
const mainJs = readFileSync(join(app, 'web/main.js'), 'utf8');
const native = (path: string) => readFileSync(join(app, 'src-tauri', path), 'utf8');
// URL matching, history and titles live in the panes bundle; main.js takes them from it.
const browserNavigation = await import(
  pathToFileURL(join(process.cwd(), app, 'web/panes/browser-navigation.mjs')).href
);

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

type Tab = {
  id: string; url: string; title: string; history: string[]; historyIndex: number;
  created: boolean; loading: boolean;
};
type Call = [string, Record<string, any>];
type View = {
  url: string; loading: boolean; title: string;
  identity: { generation: number; token: string; url: string } | null;
};

const HOME = 'https://home.example/';
const settle = async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); };

/**
 * The app's own browser code over a model of the native side: views that commit
 * and finish documents by themselves, the authority each document has, and what
 * is published for agents.
 */
function browser(options: { maxTabs?: number; connected?: boolean; connectedLater?: boolean } = {}) {
  const calls: Call[] = [];
  const statuses: string[] = [];
  const views = new Map<string, View>();
  const published = new Map<string, number>();
  const project = { id: 'project-a', root: '/repo', browsersByWorktree: {} as Record<string, any> };
  const pane = { id: 'web-pane', kind: 'web', projectId: project.id, worktreePath: '/repo' };
  const state = { env: {}, projects: [project], activeProjectId: project.id };
  let connected = options.connected ?? true;
  const gates: Record<string, Array<() => void>> = {};
  const held = new Set<string>();
  const hooks: Record<string, (args: Record<string, any>) => unknown> = {};

  const nativeLabel = (raw: string) => `psyche-browser-${raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)}`;
  const responses: Record<string, (args: Record<string, any>) => unknown> = {
    browser_navigate(args) {
      views.set(nativeLabel(args.label), {
        url: args.url, loading: false, title: '',
        identity: { generation: args.generation, token: args.navigationToken, url: args.url },
      });
      return { terminalUrl: args.url };
    },
    browser_adopt_document(args) {
      const view = views.get(nativeLabel(args.label));
      if (!view) throw new Error('browser webview missing');
      if (view.identity && view.identity.generation >= args.generation) {
        throw new Error('browser document authority is newer than this request');
      }
      view.identity = { generation: args.generation, token: args.navigationToken, url: view.url };
      return { url: view.url, loading: view.loading };
    },
    browser_eval(args) {
      const view = views.get(nativeLabel(args.label));
      if (!view) return undefined;
      if (!view.identity) throw new Error('browser document authority is unavailable');
      if (view.identity.url !== view.url) {
        view.identity = null;
        throw new Error('browser document authority was replaced');
      }
      return undefined;
    },
    browser_destroy(args) { views.delete(nativeLabel(args.label)); },
    control_provider_start() {
      if (!connected) throw new Error('control service is not running');
      return { projectRoot: '/repo', providerId: 'desktop' };
    },
    control_provider_upsert(args) {
      published.set(args.resource.id, args.resource.generation);
      return { generation: args.resource.generation };
    },
    control_provider_remove(args) {
      if (published.get(args.tabId) === args.generation) published.delete(args.tabId);
      return true;
    },
  };
  const invoke = async (command: string, args: Record<string, any> = {}) => {
    calls.push([command, args]);
    if (held.has(command)) await new Promise<void>((resolve) => (gates[command] ??= []).push(resolve));
    if (hooks[command]) {
      const outcome = hooks[command](args);
      if (outcome !== undefined) return outcome;
    }
    return responses[command]?.(args);
  };

  const names = [
    'browserLabelForTab', 'nativeBrowserLabel', 'browserTabLifecycle', 'browserPaneLifecycle', 'browserTabIsClosing',
    'browserPaneIsClosing', 'beginBrowserNavigation', 'invalidateBrowserNavigation', 'browserNavigationIsCurrent',
    'browserNavigationOwnsVisiblePane', 'discardObsoleteBrowserNavigation', 'ensureBrowserControlProvider',
    'browserControlResource', 'browserControlTitle', 'publishBrowserControlResource', 'removeBrowserControlResource',
    'browserDocumentAuthorityLost', 'invalidateBrowserAutomation', 'installBrowserAutomationForPair',
    'browserProjectContextIsCurrent', 'browserTabForNativeLabel',
    'browserNativeEventContext', 'browserNativeDocumentReplacementContext',
    'rotateBrowserAuthorityForNativeReplacement', 'reclaimBrowserDocument', 'browserReplacementInProgress',
    'markBrowserTabLoaded', 'browserNewWindowAllowed', 'handleBrowserNewWindow', 'handleBrowserActivity',
    'handleBrowserLoadFailed', 'handleBrowserPageLoad', 'browserTitleEventContext', 'handleBrowserTitle',
    'browserDocumentEventContext', 'adoptBrowserDocumentEvent', 'handleBrowserRoute',
    'ensureBrowserModel', 'makeBrowserTabId', 'tabTitle', 'currentBrowserTab', 'createBrowserTab', 'closeBrowserTab',
    'restoreDormantBrowserTab', 'activateBrowserTab', 'syncUrlInput', 'syncProjectBrowser', 'browserTabHasView',
    'syncBrowserBounds', 'navigateBrowser', 'navigateBrowserForContext', 'normaliseUrl', 'boundedBrowserError',
  ];
  const api = Function(
    'state', 'settings', 'project', 'pane', 'invoke', 'statuses', 'render', 'previewEmpty', 'browserNavigation',
    `"use strict";
    var {
      browserUrlsMatch, browserUrlsShareOrigin, recordBrowserHistoryUrl,
      normaliseBrowserEventTitle, browserNativeUrl, queueBrowserNavigation,
    } = browserNavigation;
    var HARD_MAX_BROWSER_TABS_PER_PROJECT = 20, PsycheControl = { browserAutomationSource: function () { return "automation"; } };
    var window = { PsycheControl: PsycheControl };
    var browserTabLifecycleStates = new WeakMap(), browserPaneLifecycleStates = new WeakMap();
    var browserControlProviders = new Map(), browserAutomationSnapshotRefs = new Map(), browserCreationFlights = new Map();
    var urlDraftTabId = null, urlInput = { value: "" }, preview = null, previewClass = null;
    ${mainJs.match(/var BROWSER_REDIRECT_MS = \d+;/)![0]}
    ${mainJs.match(/var BROWSER_ADOPT_ATTEMPTS = \d+;/)![0]}
    ${mainJs.match(/var BROWSER_NEW_WINDOW_LIMIT = [\s\S]*?var browserNewWindowTimes = \[\];/)![0]}
    function activeProject() { return state.projects.find(function (p) { return p.id === state.activeProjectId; }) || null; }
    function findProject(id) { return state.projects.find(function (p) { return p.id === id; }) || null; }
    function activeWorkspaceRoot(p) { return p && p.root; }
    function findBrowserPane(id) { return id === project.id ? pane : null; }
    function findThread(id) { return id === pane.id ? pane : null; }
    function browserControlViewport() { return { width: 800, height: 600 }; }
    function visibleBrowserBounds() { return { x: 0, y: 0, w: 800, h: 600 }; }
    function focusBrowserPaneForNavigation() { return Promise.resolve(true); }
    function scheduleBrowserBounds() {}
    function markActiveSurface() {}
    function saveWorkspaceSoon() {}
    function updateBrowserControls() {}
    function setStatus(message) { statuses.push(message); }
    function renderBrowserTabs() { render(); syncUrlInput(); }
    ${names.map(functionSource).join('\n')}
    return { ${names.join(', ')}, urlInput };`,
  )(
    state, { maxBrowserTabsPerProject: options.maxTabs ?? 10 }, project, pane, invoke, statuses, () => {},
    { hidden: false }, browserNavigation,
  );

  const model = () => api.ensureBrowserModel(project, '/repo') as { tabs: Tab[]; activeTabId: string };
  const active = () => model().tabs.find((tab) => tab.id === model().activeTabId)!;
  const labelOf = (tab: Tab) => nativeLabel(api.browserLabelForTab(project, tab));
  const viewOf = (tab: Tab) => views.get(labelOf(tab))!;
  const load = (tab: Tab, phase: string) => api.handleBrowserPageLoad({
    payload: { label: labelOf(tab), url: viewOf(tab).url, phase, navigationToken: null },
  });
  return {
    api, calls, statuses, views, published, state, project, held, hooks, model, active, labelOf, viewOf,
    lifecycle: (tab: Tab) => api.browserTabLifecycle(tab),
    connect: () => { connected = true; },
    release(command: string) { held.delete(command); for (const open of gates[command] ?? []) open(); gates[command] = []; },
    commandNames: () => calls.map(([command]) => command),
    async open(url = HOME) {
      const tab = api.createBrowserTab(project, url, true, '/repo') as Tab;
      await api.navigateBrowser(url, { tabId: tab.id, preserveHistory: true });
      await settle();
      calls.length = 0;
      return tab;
    },
    /** The page in the view goes to another document by itself, as a clicked link does. */
    arrive(tab: Tab, url: string) {
      const view = viewOf(tab);
      Object.assign(view, { url, loading: true, identity: null });
      return load(tab, 'started');
    },
    finish(tab: Tab) {
      viewOf(tab).loading = false;
      return load(tab, 'finished');
    },
  };
}

describe('a page that goes to another page by itself', () => {
  it('stays in its view, with a fresh authority published after the old one is revoked', async () => {
    const web = browser();
    const tab = await web.open();
    expect(web.published.get(tab.id)).toBe(web.lifecycle(tab).controlGeneration);

    await web.arrive(tab, 'https://next.example/article');
    expect(web.commandNames()).toEqual(['control_provider_remove', 'browser_adopt_document', 'control_provider_upsert']);
    expect(tab).toMatchObject({
      url: 'https://next.example/article', title: 'next.example', created: true, loading: true,
      history: [HOME, 'https://next.example/article'], historyIndex: 1,
    });
    expect(web.api.urlInput.value).toBe('https://next.example/article');

    web.finish(tab);
    await settle();
    expect(tab.loading).toBe(false);
    const lifecycle = web.lifecycle(tab);
    expect(web.viewOf(tab).identity).toEqual({
      generation: lifecycle.liveGeneration, token: lifecycle.liveNavigationToken, url: 'https://next.example/article',
    });
    expect(web.published.get(tab.id)).toBe(lifecycle.controlGeneration);
    expect(web.commandNames()).not.toContain('browser_destroy');
    expect(web.commandNames()).not.toContain('browser_navigate');
    expect(web.statuses).toEqual([]);
  });

  it('lands on the last page when it moves again, or finishes, while it is being claimed', async () => {
    const web = browser();
    const tab = await web.open();
    web.held.add('control_provider_remove');
    const first = web.arrive(tab, 'https://one.example/');
    await settle();
    web.arrive(tab, 'https://two.example/');
    web.finish(tab);
    web.release('control_provider_remove');
    await first;
    await settle();
    expect(tab).toMatchObject({ url: 'https://two.example/', loading: false, created: true });
    expect(web.viewOf(tab).identity?.url).toBe('https://two.example/');
    expect(web.published.get(tab.id)).toBe(web.lifecycle(tab).controlGeneration);

    // The page moves on after the native side has answered, before the app hears.
    let moved = false;
    web.hooks.browser_adopt_document = (args) => {
      if (moved) return undefined;
      moved = true;
      const view = web.viewOf(tab);
      view.identity = { generation: args.generation, token: args.navigationToken, url: view.url };
      const answer = { url: view.url, loading: view.loading };
      web.arrive(tab, 'https://four.example/');
      return answer;
    };
    await web.arrive(tab, 'https://three.example/');
    expect(tab.url).toBe('https://four.example/');
    expect(web.viewOf(tab).identity).toMatchObject({ url: 'https://four.example/', generation: web.lifecycle(tab).liveGeneration });
  });

  it('stops claiming a page that never stops moving, so an address typed next still loads', async () => {
    const web = browser();
    const tab = await web.open();
    let claims = 0;
    web.hooks.browser_adopt_document = (args) => {
      claims += 1;
      const view = web.viewOf(tab);
      view.identity = { generation: args.generation, token: args.navigationToken, url: view.url };
      const answer = { url: view.url, loading: true };
      web.arrive(tab, `https://loop.example/${claims}`);
      return answer;
    };
    await web.arrive(tab, 'https://loop.example/0');
    expect(claims).toBe(8);
    expect(web.lifecycle(tab).replacementOperation).toBeNull();
  });

  it('keeps the title the page gave itself when it finishes', async () => {
    const web = browser();
    const tab = await web.open();
    await web.arrive(tab, 'https://next.example/article');
    const lifecycle = web.lifecycle(tab);
    expect(web.api.handleBrowserTitle({ payload: {
      label: web.labelOf(tab), url: tab.url, title: 'An article',
      generation: lifecycle.liveGeneration, navigationToken: lifecycle.liveNavigationToken,
    } })).toBe(true);
    web.finish(tab);
    await settle();
    expect(tab.title).toBe('An article');
  });

  it('puts a followed link in the history, and leaves out a page that only redirected', async () => {
    const web = browser();
    const tab = await web.open();
    await web.arrive(tab, 'https://redirect.example/go');
    await web.arrive(tab, 'https://landing.example/');
    expect(tab.history).toEqual([HOME, 'https://landing.example/']);
    expect(tab.historyIndex).toBe(1);
    web.finish(tab);
    await web.arrive(tab, 'https://landing.example/next');
    expect(tab.history).toEqual([HOME, 'https://landing.example/', 'https://landing.example/next']);
    // Slow to load is not a redirect: a page someone read for a while stays.
    web.lifecycle(tab).documentStartedAt -= 5000;
    await web.arrive(tab, 'https://slow.example/');
    expect(tab.history.slice(-2)).toEqual(['https://landing.example/next', 'https://slow.example/']);
  });

  it('keeps the page when agents could not be shut out, and gives it to none until they are', async () => {
    const web = browser();
    const tab = await web.open();
    const before = web.published.get(tab.id);
    web.hooks.control_provider_remove = () => { throw new Error('control provider request timed out'); };
    await web.arrive(tab, 'https://next.example/');
    expect(tab).toMatchObject({ url: 'https://next.example/', created: true });
    expect(web.views.has(web.labelOf(tab))).toBe(true);
    expect(web.lifecycle(tab)).toMatchObject({ quarantinedControlGeneration: before, controlGeneration: 0 });
    expect(web.commandNames()).not.toContain('control_provider_upsert');
    expect(web.statuses).toEqual(["Agents can't use this page: control provider request timed out"]);

    // The next page tries again, and revokes exactly what was left behind.
    delete web.hooks.control_provider_remove;
    web.calls.length = 0;
    await web.arrive(tab, 'https://after.example/');
    await settle();
    expect(web.calls[0]).toEqual(['control_provider_remove', expect.objectContaining({ generation: before })]);
    expect(web.lifecycle(tab).quarantinedControlGeneration).toBe(0);
    expect(web.published.get(tab.id)).toBe(web.lifecycle(tab).controlGeneration);
  });

  it('claims the page again when it finishes if the native side refused it at first', async () => {
    const web = browser();
    const tab = await web.open();
    let refused = 0;
    web.hooks.browser_adopt_document = () => { if (!refused) { refused += 1; throw new Error('browser navigation is in progress'); } };
    await web.arrive(tab, 'https://next.example/');
    expect(tab).toMatchObject({ url: 'https://next.example/', created: true });
    expect(web.published.has(tab.id)).toBe(false);
    web.finish(tab);
    await settle();
    expect(web.viewOf(tab).identity?.generation).toBe(web.lifecycle(tab).liveGeneration);
    expect(web.published.get(tab.id)).toBe(web.lifecycle(tab).controlGeneration);
  });

  it('does not bring back a tab closed while its page is being claimed', async () => {
    const web = browser();
    const tab = await web.open();
    const other = await web.open('https://other.example/');
    web.api.activateBrowserTab(web.project, tab.id);
    web.held.add('browser_adopt_document');
    const claim = web.arrive(tab, 'https://next.example/');
    await settle();
    const closed = web.api.closeBrowserTab(web.project, tab.id, '/repo');
    web.release('browser_adopt_document');
    await expect(closed).resolves.toBe(true);
    await expect(claim).resolves.toBe(false);
    await settle();
    expect(web.model().tabs.map(({ id }) => id)).toEqual([other.id]);
    expect(web.published.has(tab.id)).toBe(false);
    expect(web.views.has(web.labelOf(tab))).toBe(false);
  });
});

describe('going to an address after a page moved by itself', () => {
  it('waits for the page to be claimed, then goes there', async () => {
    const web = browser();
    const tab = await web.open();
    web.held.add('browser_adopt_document');
    const claim = web.arrive(tab, 'https://next.example/');
    await settle();
    const typed = web.api.navigateBrowser('https://typed.example/', { tabId: tab.id });
    await settle();
    expect(web.commandNames()).not.toContain('browser_navigate');
    web.release('browser_adopt_document');
    await claim;
    await expect(typed).resolves.toBe(true);
    expect(tab.url).toBe('https://typed.example/');
    expect(web.published.get(tab.id)).toBe(web.lifecycle(tab).controlGeneration);
  });

  it('is not refused because the page left its authority behind', async () => {
    const web = browser();
    const tab = await web.open();
    // A single-page app changed its address before the app heard of it.
    web.viewOf(tab).url = `${HOME}inbox`;
    await expect(web.api.navigateBrowser('https://typed.example/', { tabId: tab.id })).resolves.toBe(true);
    // A view whose page never arrived has no authority at all.
    web.viewOf(tab).identity = null;
    await expect(web.api.navigateBrowser('https://again.example/', { tabId: tab.id })).resolves.toBe(true);
    expect(tab.url).toBe('https://again.example/');
    expect(web.statuses).toEqual([]);
  });

  it('still refuses when the page could not be told to stop for another reason', async () => {
    const web = browser();
    const tab = await web.open();
    web.hooks.browser_eval = () => { throw new Error('webview is not responding'); };
    await expect(web.api.navigateBrowser('https://typed.example/', { tabId: tab.id })).resolves.toBe(false);
    expect(web.commandNames()).not.toContain('browser_navigate');
  });

  it('claims the page it led to when that one redirected as soon as it loaded', async () => {
    const web = browser();
    const tab = await web.open();
    web.hooks.browser_navigate = (args) => {
      web.views.set(web.labelOf(tab), { url: 'https://landing.example/', loading: false, title: '', identity: null });
      web.api.handleBrowserPageLoad({ payload: { label: web.labelOf(tab), url: 'https://landing.example/', phase: 'started' } });
      return { terminalUrl: args.url };
    };
    await web.api.navigateBrowser('https://typed.example/', { tabId: tab.id });
    await settle();
    expect(tab).toMatchObject({ url: 'https://landing.example/', created: true, loading: false });
    expect(web.viewOf(tab).identity?.generation).toBe(web.lifecycle(tab).liveGeneration);
    expect(web.published.get(tab.id)).toBe(web.lifecycle(tab).controlGeneration);
  });

  it('works when the project has no control service to publish pages to', async () => {
    const web = browser({ connected: false });
    const tab = await web.open();
    await web.arrive(tab, 'https://next.example/');
    expect(tab).toMatchObject({ url: 'https://next.example/', created: true });
    await expect(web.api.navigateBrowser('https://typed.example/', { tabId: tab.id })).resolves.toBe(true);
    expect(web.statuses).toEqual([]);
    expect(web.lifecycle(tab).quarantinedControlGeneration).toBe(0);
  });
});

describe('links that open a new tab', () => {
  const ask = (web: ReturnType<typeof browser>, tab: Tab, url: unknown) =>
    web.api.handleBrowserNewWindow({ payload: { label: web.labelOf(tab), url } });

  it('open beside the page, and load there', async () => {
    const web = browser();
    const tab = await web.open();
    const last = await web.open('https://last.example/');
    await web.api.activateBrowserTab(web.project, tab.id);
    await expect(ask(web, tab, 'https://linked.example/page')).resolves.toBe(true);
    const opened = web.active();
    expect(web.model().tabs.map(({ id }) => id)).toEqual([tab.id, opened.id, last.id]);
    expect(opened).toMatchObject({ url: 'https://linked.example/page', created: true, history: ['https://linked.example/page'] });
    expect(web.viewOf(opened).url).toBe('https://linked.example/page');
    expect(tab.url).toBe(HOME);
  });

  it('wait in the background when the page asking is not the one on screen', async () => {
    const web = browser();
    const tab = await web.open();
    const front = await web.open('https://front.example/');
    await expect(ask(web, tab, 'https://linked.example/')).resolves.toBe(true);
    expect(web.active().id).toBe(front.id);
    const opened = web.model().tabs[1];
    expect(opened).toMatchObject({ url: 'https://linked.example/', created: false });
    expect(web.commandNames()).not.toContain('browser_navigate');
    await web.api.activateBrowserTab(web.project, opened.id);
    expect(opened.created).toBe(true);
  });

  it('open in the page itself when there is no room for another tab', async () => {
    const web = browser({ maxTabs: 1 });
    const tab = await web.open();
    await expect(ask(web, tab, 'https://linked.example/')).resolves.toBe(true);
    expect(web.model().tabs).toHaveLength(1);
    expect(tab.url).toBe('https://linked.example/');
  });

  it('open only web pages, only for a page the app knows, and only a few in a row', async () => {
    const web = browser({ maxTabs: 20 });
    const tab = await web.open();
    for (const url of ['about:blank', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', '', null]) {
      await expect(ask(web, tab, url)).resolves.toBe(false);
    }
    await expect(web.api.handleBrowserNewWindow({ payload: { label: 'psyche-browser-unknown', url: HOME } })).resolves.toBe(false);
    expect(web.model().tabs).toHaveLength(1);
    const opened: boolean[] = [];
    for (let index = 0; index < 9; index += 1) opened.push(await ask(web, web.active(), `https://linked.example/${index}`));
    expect(opened.filter(Boolean)).toHaveLength(6);
    expect(web.statuses).toContain('This page is opening too many tabs');
  });
});

describe('what the browser shows while it works', () => {
  it('shows loading from the moment a link is followed, and stops when it fails', async () => {
    const web = browser();
    const tab = await web.open();
    const activity = (loading: unknown) => web.api.handleBrowserActivity({ payload: { label: web.labelOf(tab), loading } });
    expect(activity(true)).toBe(true);
    expect(tab.loading).toBe(true);
    expect(web.api.handleBrowserLoadFailed({ payload: {
      label: web.labelOf(tab), message: 'A server with the specified hostname could not be found.',
    } })).toBe(true);
    expect(activity(false)).toBe(true);
    expect(tab).toMatchObject({ loading: false, url: HOME, created: true });
    expect(web.statuses).toEqual(['A server with the specified hostname could not be found.']);
    expect(activity('yes')).toBe(false);
  });

  it('shows a page while its first load is on the way', async () => {
    const web = browser();
    const tab = web.api.createBrowserTab(web.project, HOME, true, '/repo') as Tab;
    web.api.syncBrowserBounds();
    expect(web.calls.at(-1)).toEqual(['browser_hide_all_except', { label: null }]);
    web.held.add('browser_navigate');
    const opening = web.api.navigateBrowser(HOME, { tabId: tab.id, preserveHistory: true });
    await settle();
    expect(tab).toMatchObject({ created: false, loading: true });
    web.calls.length = 0;
    web.api.syncBrowserBounds();
    expect(web.commandNames()).toEqual(['browser_hide_all_except', 'browser_set_bounds']);
    expect(web.calls[0][1].label).toBe(web.api.browserLabelForTab(web.project, tab));
    web.release('browser_navigate');
    await opening;
  });

  it('follows an address the page changed in place', async () => {
    const web = browser();
    const tab = await web.open();
    const lifecycle = web.lifecycle(tab);
    expect(web.api.handleBrowserRoute({ payload: {
      label: web.labelOf(tab), url: `${HOME}inbox`, title: 'Inbox',
      generation: lifecycle.liveGeneration, navigationToken: lifecycle.liveNavigationToken,
    } })).toBe(true);
    expect(tab).toMatchObject({ url: `${HOME}inbox`, title: 'Inbox', history: [HOME, `${HOME}inbox`] });
    expect(web.api.urlInput.value).toBe(`${HOME}inbox`);
  });
});

describe('the native side', () => {
  const lib = native('src/lib.rs');
  const documents = native('src/browser_document.rs');
  const focus = native('src/browser_focus.rs');

  it('never asks a view for its address the way that aborts the app', () => {
    expect(lib).not.toMatch(/\b(?:webview|browser)\s*\.url\(\)/);
    expect(documents).toContain('pub(crate) fn browser_view_url');
    expect(documents).toMatch(/#\[cfg\(not\(target_os = "macos"\)\)\]\s*\{\s*webview\.url\(\)/);
    for (const command of ['browser_eval', 'browser_script', 'browser_snapshot']) {
      expect(lib).toMatch(new RegExp(`fn ${command}\\([\\s\\S]{0,1200}live_browser_document_url\\(`));
    }
  });

  it('gives no page a window of its own, and hands only web pages to the app', () => {
    expect(lib).toMatch(/\.on_new_window\(move \|url, _features\| \{[\s\S]{0,400}new_window_request\([\s\S]{0,300}NewWindowResponse::Deny\s*\}\)/);
    expect(lib).not.toContain('NewWindowResponse::Allow');
    expect(lib).toContain('emit_to("main", "browser:new-window"');
    expect(mainJs).toContain('listen("browser:new-window"');
    // The opener plugin's page script cancels clicks on target="_blank" links.
    expect(native('src/app.rs')).toMatch(/tauri_plugin_opener::Builder::new\(\)\s*\.open_js_links_on_click\(false\)/);
  });

  it('lets only the app claim a document, once the old authority is gone', () => {
    expect(documents).toMatch(/pub\(crate\) async fn browser_adopt_document\([\s\S]{0,320}\{\n\s*crate::ensure_trusted_browser_caller\(webview\.label\(\)\)\?;/);
    expect(documents).toMatch(/BROWSER_NAVIGATION_WAITERS\.lock\(\)\.contains_key\(label\)[\s\S]{0,400}current\.generation >= generation[\s\S]{0,600}install_browser_focus_identity\(/);
    expect(JSON.parse(native('capabilities/default.json')).permissions).toContain('allow-browser-adopt-document');
    expect(native('permissions/autogenerated/browser_adopt_document.toml')).toContain('commands.allow = ["browser_adopt_document"]');
    expect(native('build.rs')).toContain('"browser_adopt_document"');
    expect(lib).toMatch(/retire_browser_authority_for_page_load\([^;]*\);\s*note_document_committed\(/);
  });

  it('reports loading, in-place addresses and failed links on macOS', () => {
    expect(focus).toContain('observeValueForKeyPath:ofObject:change:context:');
    expect(focus).toMatch(/Some\("URL" \| "title"\) if !loading => \{/);
    for (const event of ['browser:activity', 'browser:load-failed']) {
      expect(focus).toContain(`"${event}"`);
      expect(mainJs).toContain(`listen("${event}"`);
    }
    expect(lib).toContain('sel!(webView:didFailProvisionalNavigation:withError:)');
  });
});
