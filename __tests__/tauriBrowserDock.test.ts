import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const PsychePanes = await import(pathToFileURL(resolve('native/desktop/psyche-build-tauri/web/panes/pane-entry.js')).href);
const mainJs = readFileSync('native/desktop/psyche-build-tauri/web/main.js', 'utf8');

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

type Layout = { root: any; focusedLeafId: string | null; unstacked?: unknown };
type Thread = { id: string; kind: string; projectId: string; worktreePath: string };

/** The real placement code over the real pane tree, for one workspace. */
function workspace(width = 1000, height = 700) {
  const threads: Thread[] = [];
  const paneLayouts = new Map<string, Layout>();
  const key = 'project\u0000/repo';
  let next = 0;
  const api = Function(
    'PsychePanes', 'paneLayouts', 'nextPaneId', 'measuredTerminalHost', 'findThread', 'activePaneLayout',
    'renderPaneWorkspace', 'scheduleTerminalPaneFits', 'saveWorkspaceSoon', 'resolvePaneFocusSuccessor',
    `"use strict";
    var PANE_MINIMUMS = { width: 200, height: 137, separator: 6 }, COMFORTABLE_PANE_WIDTH = 360;
    var browserPlacements = new Map(), paneFooterPopoverThreadId = null;
    ${['paneLayoutKey', 'browserDockId', 'paneAnchor', 'preparePanePlacement', 'prepareBrowserPanePlacement', 'rememberBrowserMove',
      'rememberBrowserWidth', 'commitPanePlacement', 'movePaneTo', 'detachThreadPane'].map(functionSource).join('\n')}
    return { preparePanePlacement, prepareBrowserPanePlacement, commitPanePlacement, movePaneTo, detachThreadPane };`,
  )(
    PsychePanes, paneLayouts, (prefix: string) => `${prefix}-${next += 1}`,
    () => ({ x: 0, y: 0, width, height }), (id: string) => threads.find((thread) => thread.id === id) ?? null,
    () => paneLayouts.get(key) ?? null, vi.fn(), vi.fn(), vi.fn(), (_layout: unknown, id: string | null) => id,
  );
  const open = (id: string, kind = 'shell') => {
    const prepare = kind === 'web' ? api.prepareBrowserPanePlacement : api.preparePanePlacement;
    const placement = prepare(id, 'project', '/repo');
    if (!placement) return false;
    api.commitPanePlacement(placement);
    if (!threads.some((thread) => thread.id === id)) threads.push({ id, kind, projectId: 'project', worktreePath: '/repo' });
    return true;
  };
  /** A new session, the way createThread places one. */
  const start = (id: string) => {
    const placement = api.preparePanePlacement(id, 'project', '/repo', true);
    if (!placement) return false;
    api.commitPanePlacement(placement);
    threads.push({ id, kind: 'shell', projectId: 'project', worktreePath: '/repo' });
    return true;
  };
  const widths = () => Object.fromEntries(PsychePanes.layoutRects(
    paneLayouts.get(key)!.root, { x: 0, y: 0, width, height }, { width: 200, height: 137, separator: 6 },
  ).leaves.map((leaf: any) => [leaf.threadId, leaf.width]));
  const close = (id: string) => api.detachThreadPane(threads.find((thread) => thread.id === id));
  /** Rows as "a / b" and columns side by side as "[a | b]". */
  const shape = (node = paneLayouts.get(key)?.root): string => {
    if (!node) return '';
    if (node.type === 'leaf') return node.threadId;
    const parts = `${shape(node.first)} ${node.orientation === 'row' ? '|' : '/'} ${shape(node.second)}`;
    return `(${parts})`;
  };
  const layout = () => paneLayouts.get(key)!;
  const focus = (id: string) => { layout().focusedLeafId = PsychePanes.findLeafByThreadId(layout().root, id)!.id; };
  return { open, start, widths, close, shape, layout, focus, move: api.movePaneTo as (a: string, b: string, position: string) => boolean };
}

describe('the browser on the right edge', () => {
  it('takes the full height beside however many panes are open', () => {
    const { open, shape } = workspace();
    open('a'); open('b'); open('c');
    open('web', 'web');
    expect(shape()).toBe('((a / (b / c)) | web)');
  });

  it('leaves new panes to the others, even with the browser focused', () => {
    const { open, shape, layout, focus } = workspace();
    open('a');
    open('web', 'web');
    focus('web');
    open('b');
    expect(shape()).toBe('((a / b) | web)');
    expect(PsychePanes.findLeafById(layout().root, layout().focusedLeafId!)?.threadId).toBe('b');
  });

  it('moves over for the first pane when it was alone', () => {
    const { open, shape } = workspace();
    open('web', 'web');
    expect(shape()).toBe('web');
    open('a');
    expect(shape()).toBe('(a | web)');
  });

  it('keeps side-by-side panes where they are when they stay readable', () => {
    const { open, move, shape } = workspace(1600);
    open('a'); open('b');
    move('b', 'a', 'right');
    open('web', 'web');
    expect(shape()).toBe('((a | b) | web)');
  });

  it('stacks them when they would not, and puts them back afterwards', () => {
    const { open, close, move, shape, layout } = workspace(1000);
    open('a'); open('b');
    move('b', 'a', 'right');
    const before = layout().root;
    open('web', 'web');
    expect(shape()).toBe('((a / b) | web)');
    close('web');
    expect(layout().root).toBe(before);
  });

  it('keeps the stack when the panes have changed since', () => {
    const { open, close, move, shape } = workspace(1000);
    open('a'); open('b');
    move('b', 'a', 'right');
    open('web', 'web');
    open('c');
    close('web');
    expect(shape()).toBe('(a / (b / c))');
  });

  it('comes back as wide as it was left', () => {
    const { open, close, layout } = workspace();
    open('a');
    open('web', 'web');
    layout().root = PsychePanes.resizeSplit(layout().root, layout().root.id, 0.3);
    close('web');
    open('web', 'web');
    expect(layout().root.ratio).toBe(0.3);
  });

  it('comes back where it was dragged, until it is dragged to the edge again', () => {
    const { open, close, move, shape } = workspace();
    open('a'); open('b');
    open('web', 'web');
    move('web', 'b', 'below');
    expect(shape()).toBe('(a / (b / web))');
    close('web');
    open('web', 'web');
    expect(shape()).toBe('(a / (b / web))');

    close('b');
    move('web', 'a', 'right');
    close('web');
    open('b');
    open('web', 'web');
    expect(shape()).toBe('((a / b) | web)');
  });

  it('returns to the edge when the pane it was dragged beside is gone', () => {
    const { open, close, move, shape } = workspace();
    open('a'); open('b');
    open('web', 'web');
    move('web', 'b', 'above');
    close('web');
    close('b');
    open('web', 'web');
    expect(shape()).toBe('(a | web)');
  });

  it('goes below in a window too narrow for two columns, and refuses when nothing fits', () => {
    const narrow = workspace(380, 400);
    narrow.open('a');
    narrow.open('web', 'web');
    expect(narrow.shape()).toBe('(a / web)');
    const tiny = workspace(380, 200);
    tiny.open('a');
    expect(tiny.open('web', 'web')).toBe(false);
    expect(tiny.shape()).toBe('a');
  });

  it('is used whenever the browser opens or comes back', () => {
    expect(functionSource('createBrowserPane')).toContain('prepareBrowserPanePlacement(id, project.id, worktreePath)');
    expect(functionSource('reopenThread')).toContain('thread.kind === "web" ? prepareBrowserPanePlacement : preparePanePlacement');
  });
});

describe('a new session', () => {
  it('opens beside the panes there are, in equal shares, whichever has focus', () => {
    const { start, shape, widths, focus, layout } = workspace(1212);
    start('a'); start('b');
    expect(shape()).toBe('(a | b)');
    focus('a');
    start('c');
    expect(shape()).toBe('((a | b) | c)');
    expect(Object.values(widths())).toEqual([400, 399, 401].map((width) => expect.closeTo(width, -1)));
    expect(PsychePanes.findLeafById(layout().root, layout().focusedLeafId!)?.threadId).toBe('c');
  });

  it('takes the full height beside panes that are stacked', () => {
    const { open, start, shape } = workspace();
    open('a'); open('b');
    start('c');
    expect(shape()).toBe('((a / b) | c)');
  });

  it('stays left of a browser on the right edge', () => {
    const { open, start, shape } = workspace(1600);
    open('web', 'web');
    start('a');
    expect(shape()).toBe('(a | web)');
    start('b');
    expect(shape()).toBe('((a | b) | web)');
  });

  it('goes below only when there is no room for another column, and nowhere when nothing fits', () => {
    const { start, shape } = workspace(500, 300);
    start('a'); start('b');
    expect(shape()).toBe('(a | b)');
    expect(start('c')).toBe(true);
    expect(shape()).toBe('(a | (b / c))');
    const tiny = workspace(380, 200);
    tiny.start('a');
    expect(tiny.start('b')).toBe(false);
    expect(tiny.shape()).toBe('a');
  });

  it('is placed that way again once its shell exists', () => {
    expect(functionSource('createThread').match(/preparePanePlacement\(id, projectId, worktreePath, true\)/g)).toHaveLength(2);
  });
});
