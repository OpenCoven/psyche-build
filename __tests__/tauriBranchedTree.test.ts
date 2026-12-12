import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..');
const mainJs = readFileSync(join(root, 'native/desktop/psyche-build-tauri/web/main.js'), 'utf8');
const styles = readFileSync(join(root, 'native/desktop/psyche-build-tauri/web/styles.css'), 'utf8');

function functionSource(name: string) {
  const start = mainJs.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`missing function ${name}`);
  const bodyStart = mainJs.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}') depth -= 1;
    if (depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function between(startMarker: string, endMarker: string) {
  const start = mainJs.indexOf(startMarker);
  const end = mainJs.indexOf(endMarker, start);
  if (start === -1 || end === -1) throw new Error(`missing ${startMarker}`);
  return mainJs.slice(start, end);
}

function ruleBlock(selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = styles.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : null;
}

// A minimal element: enough of the DOM for the tree-motion code, which only
// walks children, reads attributes and classes, and measures boxes.
class FakeElement {
  attrs = new Map<string, string>();
  classes = new Set<string>();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  styleProps: Record<string, string> = {};
  style = { setProperty: (name: string, value: string) => { this.styleProps[name] = value; } };
  inert = false;
  top = 0;
  offsetHeight = 0;

  constructor(classes = '', attrs: Record<string, string> = {}) {
    classes.split(/\s+/).filter(Boolean).forEach((name) => this.classes.add(name));
    Object.entries(attrs).forEach(([name, value]) => this.attrs.set(name, value));
  }

  get classList() {
    return {
      add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
      remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)),
      contains: (name: string) => this.classes.has(name),
    };
  }

  get dataset() {
    const element = this;
    return new Proxy({} as Record<string, string>, {
      get(_target, key: string) {
        const name = 'data-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
        return element.attrs.get(name);
      },
    });
  }

  get attributes() {
    return [...this.attrs.keys()].map((name) => ({ name }));
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }

  get lastElementChild() {
    return this.children[this.children.length - 1] ?? null;
  }

  get nextElementSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  getAttribute(name: string) {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  append(...children: FakeElement[]) {
    children.forEach((child) => this.appendChild(child));
    return this;
  }

  appendChild(child: FakeElement) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement) {
    this.children = this.children.filter((candidate) => candidate !== child);
    child.parentNode = null;
    return child;
  }

  addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string, event: Record<string, unknown>) {
    (this.listeners.get(type) ?? []).forEach((listener) => listener({ target: this, ...event }));
  }

  getBoundingClientRect() {
    return { top: this.top };
  }

  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  matches(compound: string) {
    if (compound === '*') return true;
    const classes = compound.match(/\.[\w-]+/g) ?? [];
    const attrs = compound.match(/\[[\w-]+\]/g) ?? [];
    return classes.every((name) => this.classes.has(name.slice(1))) &&
      attrs.every((name) => this.attrs.has(name.slice(1, -1)));
  }

  matchesSelector(selector: string): boolean {
    const parts = selector.trim().split(/\s+/);
    if (!this.matches(parts[parts.length - 1])) return false;
    let ancestor = this.parentNode;
    for (let index = parts.length - 2; index >= 0; index -= 1) {
      while (ancestor && !ancestor.matches(parts[index])) ancestor = ancestor.parentNode;
      if (!ancestor) return false;
      ancestor = ancestor.parentNode;
    }
    return true;
  }

  querySelectorAll(selector: string) {
    return this.descendants().filter((element) => element.matchesSelector(selector));
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string) {
    let element: FakeElement | null = this;
    while (element && !element.matches(selector)) element = element.parentNode;
    return element;
  }
}

type TreeMotion = {
  capture: () => unknown;
  settle: (prior: unknown) => void;
};

function sessionTreeMotion(options: {
  list: FakeElement;
  state: { activeProjectId: string };
  reducedMotion?: boolean;
}): TreeMotion {
  const block = between('var TREE_FOLD_MS = 300;', '  function renderSessionList(options) {');
  return Function(
    'sessionListEl',
    'state',
    'window',
    `"use strict";
    ${block}
    return { capture: captureSessionTreeMotion, settle: settleSessionTreeMotion };`,
  )(
    options.list,
    options.state,
    { matchMedia: () => ({ matches: Boolean(options.reducedMotion) }) },
  ) as TreeMotion;
}

function branchGroup(key: string, expanded: boolean, rows: FakeElement[] = []) {
  const group = new FakeElement('session-branch', {
    'data-tree-item': 'branch',
    'data-tree-key': key,
    'aria-expanded': expanded ? 'true' : 'false',
    role: 'treeitem',
    tabindex: '-1',
  });
  group.appendChild(new FakeElement('session-branch-head'));
  if (expanded) {
    const children = new FakeElement('session-branch-children', { role: 'group' });
    const category = new FakeElement('session-category', { 'data-virtual-row-start': '0' });
    rows.forEach((row) => category.appendChild(row));
    children.appendChild(category);
    group.appendChild(children);
  }
  return group;
}

function sessionRow(key: string, active = false) {
  const wrap = new FakeElement('session-row-wrap', { role: 'none' });
  const row = new FakeElement('session-row' + (active ? ' active' : ''), {
    'data-tree-item': 'session',
    'data-tree-key': key,
    role: 'treeitem',
    tabindex: '-1',
    'aria-selected': active ? 'true' : 'false',
  });
  wrap.appendChild(row);
  return wrap;
}

function render(list: FakeElement, ...groups: FakeElement[]) {
  list.children.slice().forEach((child) => list.removeChild(child));
  groups.forEach((group) => list.appendChild(group));
}

describe('branched sidebar tree', () => {
  it('draws trunks, curved branches and an accent reach in the Coven palette', () => {
    const trunk = ruleBlock('.session-list .session-branch-children') ?? '';
    expect(trunk).toMatch(/background-image:\s*linear-gradient\(var\(--tree-line\), var\(--tree-line\)\)/);
    expect(trunk).toMatch(/background-size:\s*1px calc\(100% - var\(--session-row-h\) \/ 2 - var\(--tree-r\)\)/);
    const elbow = ruleBlock('.session-list .session-branch-children .session-row-wrap::before') ?? '';
    expect(elbow).toMatch(/border-bottom-left-radius:\s*var\(--tree-r\)/);
    expect(elbow).toMatch(/border-left-width:\s*1px/);
    expect(elbow).toMatch(/border-bottom-width:\s*1px/);
    const reach = ruleBlock('.session-list .session-branch-children.has-reach::after') ?? '';
    expect(reach).toMatch(/height:\s*max\(0px, calc\(var\(--tree-reach\) - var\(--tree-r\)\)\)/);
    expect(reach).toMatch(/background:\s*var\(--tree-reach-color\)/);
    expect(reach).toMatch(/transform-origin:\s*top/);
    expect(ruleBlock('.session-list .session-branch-children.is-drawing::after'))
      .toMatch(/animation:\s*tree-draw-down var\(--tree-draw-ms\) var\(--tree-ease\) both/);
    expect(ruleBlock('.session-list .session-branch-children .session-row-wrap.is-reach-end::before'))
      .toMatch(/border-color:\s*var\(--tree-reach-color\)/);
    expect(styles).toMatch(/--tree-line:\s*rgba\(var\(--rgb-ink\), 0\.13\)/);
    expect(styles).toMatch(/--tree-reach-color:\s*var\(--accent\)/);
    expect(styles).toMatch(/--tree-ink:\s*color-mix\(in srgb, var\(--text\) 58%, transparent\)/);
    expect(ruleBlock('.session-list .session-row.active .session-title'))
      .toMatch(/color:\s*var\(--porcelain\)/);
    expect(ruleBlock('.session-list .session-branch-children .session-row.active::before'))
      .toMatch(/content:\s*none/);
  });

  it('folds, draws and glides with compositor-only motion and honours reduced motion', () => {
    // The compositor audit allows only transform and opacity in keyframes, so
    // the fold glides what lies below instead of easing grid rows.
    expect(styles).toMatch(/@keyframes tree-shift \{ from \{ transform: translateY\(var\(--tree-shift, 0\)\); \} \}/);
    expect(styles).toMatch(/@keyframes tree-draw-down \{ from \{ transform: scaleY\(0\); \} \}/);
    expect(styles).toMatch(/@keyframes tree-children-in \{ from \{ opacity: 0; transform: translateY\(-3px\); \} \}/);
    expect(ruleBlock('.session-list .is-tree-shifting'))
      .toMatch(/animation:\s*tree-shift var\(--tree-fold-ms\) var\(--tree-ease\) both/);
    expect(ruleBlock('.session-list .is-folding > .tree-ghost'))
      .toMatch(/position:\s*absolute[\s\S]*top:\s*var\(--tree-ghost-top, 0\)/);
    expect(styles).toMatch(/--tree-ease:\s*cubic-bezier\(0\.23, 1, 0\.32, 1\)/);
    expect(ruleBlock('.session-list .session-project.is-current::before'))
      .toMatch(/width:\s*2px[\s\S]*background:\s*var\(--accent\)/);
    expect(styles).toMatch(/@keyframes tree-marker-glide \{ from \{ transform: translateY\(var\(--tree-marker-from, 0\)\); \} \}/);
    const reduced = styles.slice(styles.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
    for (const selector of [
      '.session-list .is-unfolding > :last-child,',
      '.session-list .is-folding > .tree-ghost,',
      '.session-list .is-tree-shifting,',
      '.session-list .session-project.is-marker-gliding::before,',
      '.session-list .session-branch-children.is-drawing::after,',
      '.file-tree.is-drawing .tree-reach,',
      '.file-tree .file-row.is-unfolding,',
    ]) expect(reduced).toContain(selector);
    expect(reduced).toMatch(/animation:\s*none/);
  });

  it('settles motion between the rebuild and focus restoration', () => {
    const render = functionSource('renderSessionList');
    const capture = render.indexOf('var priorTreeMotion = captureSessionTreeMotion();');
    const rebuild = render.indexOf('sessionListEl.replaceChildren();');
    const settle = render.indexOf('settleSessionTreeMotion(priorTreeMotion);');
    const focus = render.indexOf('var renderedItems = Array.prototype.slice.call(');
    expect(capture).toBeGreaterThan(-1);
    expect(capture).toBeLessThan(rebuild);
    expect(settle).toBeGreaterThan(rebuild);
    expect(settle).toBeLessThan(focus);
  });

  it('folds a single collapsed group behind an inert copy of its old children', () => {
    vi.useFakeTimers();
    try {
      const list = new FakeElement('session-list');
      const state = { activeProjectId: 'p1' };
      const motion = sessionTreeMotion({ list, state });
      render(list, branchGroup('b1', true, [sessionRow('s1'), sessionRow('s2')]), branchGroup('b2', true));
      motion.settle(motion.capture());
      const oldChildren = list.children[0].children[1];
      oldChildren.offsetHeight = 88;

      const prior = motion.capture();
      const folded = branchGroup('b1', false);
      folded.children[0].offsetHeight = 28;
      const below = branchGroup('b2', true);
      render(list, folded, below);
      motion.settle(prior);

      expect(folded.classes.has('is-folding')).toBe(true);
      expect(oldChildren.styleProps['--tree-ghost-top']).toBe('28px');
      expect(below.classes.has('is-tree-shifting')).toBe(true);
      expect(below.styleProps['--tree-shift']).toBe('88px');
      expect(folded.children[1]).toBe(oldChildren);
      expect(oldChildren.inert).toBe(true);
      expect(oldChildren.getAttribute('aria-hidden')).toBe('true');
      expect(oldChildren.classes.has('tree-ghost')).toBe(true);
      for (const element of [oldChildren, ...oldChildren.descendants()]) {
        for (const { name } of element.attributes) {
          expect(name === 'aria-hidden' || !/^(data-|aria-|role$|tabindex$|id$)/.test(name)).toBe(true);
        }
      }
      expect(list.querySelectorAll('[data-tree-item]').map((item) => item.dataset.treeKey))
        .toEqual(['b1', 'b2']);

      folded.dispatch('animationend', { animationName: 'tree-draw-down' });
      expect(folded.children[1]).toBe(oldChildren);
      folded.dispatch('animationend', { animationName: 'tree-children-out' });
      expect(folded.children).toHaveLength(1);
      expect(folded.classes.has('is-folding')).toBe(false);
      expect(below.classes.has('is-tree-shifting')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unfolds a single expanded group and settles even without an animation event', () => {
    vi.useFakeTimers();
    try {
      const list = new FakeElement('session-list');
      const motion = sessionTreeMotion({ list, state: { activeProjectId: 'p1' } });
      render(list, branchGroup('b1', false), branchGroup('b2', false));
      motion.settle(motion.capture());

      const prior = motion.capture();
      const opened = branchGroup('b1', true, [sessionRow('s1')]);
      opened.children[1].offsetHeight = 44;
      const below = branchGroup('b2', false);
      render(list, opened, below);
      motion.settle(prior);
      expect(opened.classes.has('is-unfolding')).toBe(true);
      expect(below.styleProps['--tree-shift']).toBe('-44px');
      expect(below.classes.has('is-tree-shifting')).toBe(true);
      vi.advanceTimersByTime(420);
      expect(opened.classes.has('is-unfolding')).toBe(false);
      expect(below.classes.has('is-tree-shifting')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not animate bulk expansion, first renders or reduced motion', () => {
    const list = new FakeElement('session-list');
    const motion = sessionTreeMotion({ list, state: { activeProjectId: 'p1' } });
    render(list, branchGroup('b1', false), branchGroup('b2', false));
    motion.settle(motion.capture());
    const prior = motion.capture();
    const first = branchGroup('b1', true);
    const second = branchGroup('b2', true);
    render(list, first, second);
    motion.settle(prior);
    expect(first.classes.has('is-unfolding')).toBe(false);
    expect(second.classes.has('is-unfolding')).toBe(false);

    const fresh = new FakeElement('session-list');
    const freshMotion = sessionTreeMotion({ list: fresh, state: { activeProjectId: 'p1' } });
    const newcomer = branchGroup('b9', true);
    const freshPrior = freshMotion.capture();
    render(fresh, newcomer);
    freshMotion.settle(freshPrior);
    expect(newcomer.classes.has('is-unfolding')).toBe(false);

    const still = new FakeElement('session-list');
    const stillMotion = sessionTreeMotion({
      list: still,
      state: { activeProjectId: 'p1' },
      reducedMotion: true,
    });
    render(still, branchGroup('b1', false));
    stillMotion.settle(stillMotion.capture());
    const stillPrior = stillMotion.capture();
    const quiet = branchGroup('b1', true, [sessionRow('s1', true)]);
    render(still, quiet);
    stillMotion.settle(stillPrior);
    expect(quiet.classes.has('is-unfolding')).toBe(false);
    expect(quiet.children[1].classes.has('has-reach')).toBe(true);
    expect(quiet.children[1].classes.has('is-drawing')).toBe(false);
  });

  it('measures the reach to the active row and draws it only when the row changes', () => {
    const list = new FakeElement('session-list');
    const motion = sessionTreeMotion({ list, state: { activeProjectId: 'p1' } });
    function build(activeKey: string) {
      const rows = ['s1', 's2', 's3'].map((key) => sessionRow(key, key === activeKey));
      const group = branchGroup('b1', true, rows);
      const trunk = group.children[1];
      trunk.top = 100;
      rows.forEach((wrap, index) => {
        wrap.top = 120 + index * 44;
        wrap.offsetHeight = 44;
      });
      render(list, group);
      return { trunk, rows };
    }

    let view = build('s2');
    motion.settle(motion.capture());
    expect(view.trunk.styleProps['--tree-reach']).toBe('86px');
    expect(view.trunk.classes.has('has-reach')).toBe(true);
    expect(view.trunk.classes.has('is-drawing')).toBe(true);
    expect(view.rows[1].classes.has('is-reach-end')).toBe(true);

    let prior = motion.capture();
    view = build('s2');
    motion.settle(prior);
    expect(view.trunk.classes.has('is-drawing')).toBe(false);
    expect(view.trunk.classes.has('has-reach')).toBe(true);

    prior = motion.capture();
    view = build('s3');
    motion.settle(prior);
    expect(view.trunk.styleProps['--tree-reach']).toBe('130px');
    expect(view.trunk.classes.has('is-drawing')).toBe(true);
  });

  it('glides the rail marker only when the current project changes', () => {
    const list = new FakeElement('session-list');
    const state = { activeProjectId: 'p1' };
    const motion = sessionTreeMotion({ list, state });
    function projects(current: string) {
      const first = new FakeElement('session-project' + (current === 'p1' ? ' is-current' : ''));
      const second = new FakeElement('session-project' + (current === 'p2' ? ' is-current' : ''));
      first.top = 40;
      second.top = 200;
      render(list, first, second);
      return [first, second];
    }
    projects('p1');
    motion.settle(motion.capture());

    let prior = motion.capture();
    let [, second] = projects('p1');
    motion.settle(prior);
    expect(list.children.some((project) => project.classes.has('is-marker-gliding'))).toBe(false);

    state.activeProjectId = 'p2';
    prior = motion.capture();
    [, second] = projects('p2');
    motion.settle(prior);
    expect(second.classes.has('is-marker-gliding')).toBe(true);
    expect(second.styleProps['--tree-marker-from']).toBe('-160px');
  });
});

describe('branched file tree', () => {
  const guides = Function(`"use strict";
    ${functionSource('fileTreeGuides')}
    return fileTreeGuides;`)() as (
    rows: Array<Record<string, unknown>>,
    selected: string,
  ) => Map<Record<string, unknown>, Record<string, unknown>>;
  const guideHtml = Function(`"use strict";
    ${functionSource('fileTreeGuideHtml')}
    return fileTreeGuideHtml;`)() as (guide: Record<string, unknown> | undefined) => string;

  const row = (path: string, depth: number) => ({ entry: { path }, key: path, depth });
  const rows = [
    row('src', 0),
    row('src/app', 1),
    row('src/app/main.ts', 2),
    row('src/app/view.ts', 2),
    row('src/index.ts', 1),
    row('src/util', 1),
    row('src/util/log.ts', 2),
    row('README.md', 0),
  ];

  it('knows which trunks pass each row and where each trunk ends', () => {
    const result = guides(rows, '');
    const at = (index: number) => result.get(rows[index])!;
    expect(at(0)).toMatchObject({ depth: 0, passing: [], continues: true });
    expect(at(1)).toMatchObject({ depth: 1, passing: [], continues: true });
    expect(at(2)).toMatchObject({ depth: 2, passing: [0], continues: true });
    expect(at(3)).toMatchObject({ depth: 2, passing: [0], continues: false });
    expect(at(4)).toMatchObject({ depth: 1, continues: true });
    expect(at(5)).toMatchObject({ depth: 1, continues: false });
    expect(at(6)).toMatchObject({ depth: 2, passing: [], continues: false });
    expect(at(7)).toMatchObject({ depth: 0, continues: false });
    expect(rows.every((fileRow) => result.get(fileRow)!.reachColumn === -1)).toBe(true);
  });

  it('runs the accent reach from the selected file\'s folder down to the file', () => {
    const result = guides(rows, 'src/index.ts');
    const at = (index: number) => result.get(rows[index])!;
    expect(at(0).reachHead).toBe(true);
    expect([1, 2, 3, 4].map((index) => at(index).reachColumn)).toEqual([0, 0, 0, 0]);
    expect([1, 2, 3, 4].map((index) => at(index).reachIndex)).toEqual([0, 1, 2, 3]);
    expect(at(4)).toMatchObject({ reachEnd: true, reachTotal: 4 });
    expect(at(5).reachColumn).toBe(-1);
    expect(guides(rows, 'README.md').get(rows[7])!.reachColumn).toBe(-1);
  });

  it('renders guides, elbows and the reach as positioned spans', () => {
    const result = guides(rows, 'src/app/view.ts');
    expect(guideHtml(result.get(rows[0]))).toBe('');
    const passing = guideHtml(result.get(rows[2]));
    expect(passing).toContain('class="tree-guide" aria-hidden="true" style="--tree-col:0"');
    expect(passing).toContain('class="tree-elbow" aria-hidden="true" style="--tree-col:1"');
    expect(passing).toContain('class="tree-guide is-tail" aria-hidden="true" style="--tree-col:1"');
    expect(passing).toContain('class="tree-reach" aria-hidden="true" style="--tree-col:1;--tree-reach-i:0;--tree-reach-n:2"');
    expect(guideHtml(result.get(rows[3])))
      .toContain('class="tree-reach tree-elbow" aria-hidden="true" style="--tree-col:1;--tree-reach-i:1;--tree-reach-n:2"');
  });

  it('wires guides, the reach draw and fold motion into the file rows', () => {
    const source = functionSource('renderFileRows');
    expect(source).toContain('var fileGuides = fileTreeGuides(fileRows, selectedFilePath);');
    expect(source).toContain('row.innerHTML = fileTreeGuideHtml(fileGuides.get(fileRow)) +');
    expect(source).toContain('row.style.paddingLeft = 10 + depth * FILE_TREE_INDENT + "px";');
    expect(source).toMatch(/fileTreeEl\.classList\.toggle\(\s*"is-drawing",\s*Boolean\(reachKey\) && reachKey !== renderedFileReachKey && treeMotionAllowed\(\)/);
    expect(source).toContain('foldFileTreeDir(row, depth, function () {');
    expect(source).toContain('fileTreeUnfoldPath = treeMotionAllowed() ? entry.path : "";');
    expect(mainJs).toContain('var FILE_TREE_INDENT = 14;');
    expect(styles).toMatch(/left:\s*calc\(14\.5px \+ var\(--tree-col\) \* var\(--tree-indent\)\)/);
  });

  it('moves the selection and its reach as soon as the active file changes', () => {
    expect(functionSource('activateFileTabNow')).toMatch(/renderFileView\(\);\s*syncFileTreeSelection\(\);\s*return true;/);
    const rendered: unknown[] = [];
    const sync = (rows: unknown[]) => Function(
      'fileTreeEl', 'renderedFileRows', 'renderFileRows',
      `"use strict"; return (${functionSource('syncFileTreeSelection')});`,
    )({}, rows, (r: unknown) => rendered.push(r)) as () => void;
    sync([])();
    expect(rendered).toHaveLength(0);
    const rows = [{ key: 'a' }];
    sync(rows)();
    expect(rendered).toEqual([rows]);
  });
});
