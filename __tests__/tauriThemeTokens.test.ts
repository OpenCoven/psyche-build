import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const webRoot = join(process.cwd(), 'native/desktop/psyche-build-tauri/web');
const mainJs = readFileSync(join(webRoot, 'main.js'), 'utf8');
const stylesCss = readFileSync(join(webRoot, 'styles.css'), 'utf8');
const indexHtml = readFileSync(join(webRoot, 'index.html'), 'utf8');
const projectFilters = await import(pathToFileURL(join(webRoot, 'sessions/project-filter.mjs')).href);

/** The theme list and default as main.js actually declares them. Parsed rather
 *  than duplicated so adding a theme to main.js fails here until it also has a
 *  block, instead of silently rendering as the neutral :root fallback. */
function declaredThemes() {
  const list = mainJs.match(/var THEMES = \[([^\]]*)\]/);
  if (!list) throw new Error('THEMES not found in main.js');
  const names = [...list[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const fallback = mainJs.match(/var DEFAULT_THEME = "([^"]+)"/);
  if (!fallback) throw new Error('DEFAULT_THEME not found in main.js');
  return { names, defaultTheme: fallback[1] };
}

function themeBlock(name: string) {
  const pattern = new RegExp(
    `:root\\[data-theme="${name}"\\]\\s*\\{([^}]*)\\}`,
    's',
  );
  const found = stylesCss.match(pattern);
  return found ? found[1] : null;
}

function customProperties(block: string) {
  return [...block.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort();
}

function customProperty(block: string, name: string) {
  const activeCss = block.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = activeCss.match(new RegExp(`${name}:\\s*([^;]+);`));
  return found ? found[1].replace(/\s+/g, ' ').trim() : null;
}

function ruleBlock(selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...stylesCss.matchAll(new RegExp(`(^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'gs'))];
  const match = matches[matches.length - 1];
  return match ? match[2] : null;
}

/** Channel spread: 0 is pure grey, larger is more saturated. */
function chroma(triplet: string) {
  const channels = triplet.split(',').map((n) => Number(n.trim()));
  return Math.max(...channels) - Math.min(...channels);
}

const MIN_DEFAULT_ACCENT_CHROMA = 20;
const MAX_DEFAULT_SURFACE_CHROMA = 4;

describe('theme tokens', () => {
  const { names, defaultTheme } = declaredThemes();

  // coven-purple is the persisted default, so it must keep an explicit block
  // that pins the canonical OpenCoven UI palette rather than inheriting the
  // unknown-theme fallback from :root.
  it.each(names)('%s has its own data-theme block', (name) => {
    expect(themeBlock(name)).not.toBeNull();
  });

  it('never leaves the default theme relying on the :root fallback', () => {
    expect(names).toContain(defaultTheme);
    expect(themeBlock(defaultTheme)).not.toBeNull();
  });

  it('declares the same token set in every theme', () => {
    const blocks = names.map((name) => themeBlock(name));
    const shapes = blocks.map((block) => customProperties(block ?? ''));
    for (const shape of shapes) expect(shape).toEqual(shapes[0]);
  });

  it('keeps the default theme graphite with a visible violet accent', () => {
    const block = themeBlock(defaultTheme) ?? '';
    const accent = block.match(/--rgb-accent:\s*([0-9,\s]+);/);
    const term = block.match(/--rgb-term:\s*([0-9,\s]+);/);
    expect(accent).not.toBeNull();
    expect(term).not.toBeNull();
    expect(chroma(accent![1])).toBeGreaterThanOrEqual(MIN_DEFAULT_ACCENT_CHROMA);
    expect(chroma(term![1])).toBeLessThanOrEqual(MAX_DEFAULT_SURFACE_CHROMA);
  });

  it('ships only the canonical Coven presentation', () => {
    expect(names).toEqual(['coven']);
    expect(defaultTheme).toBe('coven');
    expect(stylesCss.match(/:root\[data-theme="[^"]+"\]\s*\{/g)?.every(
      (selector) => selector.includes('"coven"'),
    )).toBe(true);
  });

  it('pins the Coven palette: canvas, raised charcoal, ivory, lavender, porcelain', () => {
    const block = themeBlock('coven') ?? '';

    expect({
      rgbAccent: customProperty(block, '--rgb-accent'),
      accent: customProperty(block, '--accent'),
      accentStrong: customProperty(block, '--accent-strong'),
      deep: customProperty(block, '--rgb-deep'),
      surface1: customProperty(block, '--rgb-s1'),
      surface2: customProperty(block, '--rgb-s2'),
      surface3: customProperty(block, '--rgb-s3'),
      terminal: customProperty(block, '--rgb-term'),
      text: customProperty(block, '--text'),
      textSoft: customProperty(block, '--text-soft'),
      muted: customProperty(block, '--muted'),
    }).toEqual({
      rgbAccent: '147, 134, 208',
      accent: '#9386d0',
      accentStrong: '#d7cbea',
      deep: '18, 18, 18',
      surface1: '25, 25, 25',
      surface2: '33, 33, 33',
      surface3: '44, 44, 44',
      terminal: '25, 25, 25',
      text: '#f6f0e6',
      textSoft: '#cdc6bb',
      muted: '#8f8a83',
    });
  });

  it('resolves every legacy theme slug and opacity setting to the opaque Coven canvas', () => {
    expect(mainJs).toContain('theme: DEFAULT_THEME,');
    expect(mainJs).toContain('solidBg: true,');
    expect(mainJs).toContain('bgOpacity: DEFAULT_BG_OPACITY,');
    expect(mainJs).not.toMatch(/saved\.theme|saved\.solidBg|saved\.bgOpacity/);
  });

  it('uses the canonical Coven type roles from bundled, licensed font files', () => {
    for (const [family, file] of [
      ['Inter', 'inter/inter-latin.woff2'],
      ['EB Garamond', 'eb-garamond/eb-garamond-latin.woff2'],
      ['JetBrains Mono', 'jetbrains-mono/jetbrains-mono-latin.woff2'],
    ]) {
      expect(stylesCss).toMatch(new RegExp(
        `@font-face\\s*\\{[^}]*font-family: "${family}";[^}]*url\\("\\./assets/fonts/${file.replace('.', '\\.')}"\\)`,
      ));
      expect(existsSync(join(webRoot, 'assets/fonts', file))).toBe(true);
      expect(existsSync(join(webRoot, 'assets/fonts', file.split('/')[0], 'OFL.txt'))).toBe(true);
    }
    const block = themeBlock('coven') ?? '';
    const shell = stylesCss.slice(stylesCss.lastIndexOf(':root[data-theme="coven"] {'));
    expect(block).not.toContain('--font-ui');
    expect(shell).toMatch(/--font-ui: "Inter",/);
    // Coven canon: Inter is the display face; Garamond is the editorial voice.
    expect(shell).toMatch(/--font-display: "Inter",/);
    expect(shell).toMatch(/--font-editorial: "EB Garamond",/);
    expect(shell).toMatch(/--font-mono: "JetBrains Mono",/);
  });

  it('closes the sidebar top row on the same hairline as the workspace header', () => {
    const shell = stylesCss.slice(stylesCss.lastIndexOf('/* -------- Grid: sidebar | inset card'));
    const sidebarRow = shell.match(/\n\.titlebar-sidebar \{([^}]*)\}/)![1];
    const workspaceRow = shell.match(/\n\.titlebar-workspace \{([^}]*)\}/)![1];
    expect(sidebarRow).toMatch(/height: var\(--titlebar-h\);/);
    expect(sidebarRow).toMatch(/border-bottom: 1px solid var\(--border\);/);
    expect(workspaceRow).toMatch(/border-bottom: 1px solid var\(--border\);/);
    // Both rows end on the titlebar row's last line.
    expect(workspaceRow).toMatch(/align-self: end;/);
    expect(sidebarRow).toMatch(/align-self: stretch;/);
  });

  it('keeps the title bar close to the traffic lights it holds', () => {
    const theme = stylesCss.slice(stylesCss.lastIndexOf(':root[data-theme="coven"] {'));
    const height = Number(theme.match(/--titlebar-h: (\d+)px;/)![1]);
    const gap = Number(theme.match(/--inset-gap: (\d+)px;/)![1]);
    expect(height).toBe(42);
    // The header band still clears its 28px controls on both sides.
    expect(height - gap).toBeGreaterThanOrEqual(28 + 2 * 2);

    // AppKit places the lights; the config centres them on the title row's band.
    const mac = JSON.parse(readFileSync(
      'native/desktop/psyche-build-tauri/src-tauri/tauri.macos.conf.json', 'utf8',
    ));
    expect(mac.app.windows[0].trafficLightPosition).toEqual({ x: 14, y: expect.any(Number) });
  });

  it('keeps the browser dark while it is blank or loading', () => {
    expect(ruleBlock('.preview-placeholder.loading::before')).not.toMatch(/#[0-9a-f]{3,6}/i);
    const blank = stylesCss.slice(stylesCss.indexOf('\n.preview-placeholder {')).split('/* -------- Misc')[0];
    expect(blank).toMatch(/\.preview-placeholder \{[^}]*background: rgb\(var\(--rgb-deep\)\);/);
    expect(blank).toMatch(/\.preview-empty \{[^}]*color: var\(--muted\);/);
    expect(blank).not.toMatch(/#[0-9a-f]{3,6}/i);
  });

  it('keeps the sidebar toggle in one place, open or collapsed', () => {
    const shell = stylesCss.slice(stylesCss.lastIndexOf('/* -------- Sidebar toggle'));
    const rule = (selector: string) => shell.slice(shell.indexOf(`\n${selector} {`)).split('}')[0];
    // It spans both title bar columns, so the sidebar's width cannot move it.
    expect(rule('.titlebar-sidebar-toggle')).toMatch(/grid-column: 1 \/ -1;/);
    expect(rule('.titlebar-sidebar-toggle')).toMatch(/margin-left: var\(--toggle-x\);/);
    expect(shell).not.toMatch(/data-sidebar="collapsed"\] \.titlebar-sidebar-toggle/);
    // After the window buttons, or at the edge once fullscreen removes them.
    expect(shell).toMatch(/\n\.titlebar \{ --toggle-x: calc\(var\(--titlebar-pad-l\) \+ 5px\); \}/);
    expect(shell).toMatch(/\n\.app\[data-fullscreen="true"\] > \.titlebar \{ --toggle-x: 8px; \}/);
    // A drag fires many resize events; the window is asked about fullscreen once they settle.
    expect(mainJs).toMatch(/currentWindow\.onResized\(function \(\) \{\s*clearTimeout\(fullscreenCheck\);\s*fullscreenCheck = setTimeout\(syncFullscreenState, 120\);/);
    expect(mainJs).not.toContain('onResized(syncFullscreenState)');
    // The project selector follows the toggle, so it holds still with it.
    expect(rule('.project-select')).toMatch(/margin-left: calc\(var\(--toggle-x\) \+ 30px\);/);
    expect(rule('.app[data-sidebar="collapsed"] .project-select')).not.toMatch(/margin|left/);
    // Centred, so the branch chip cannot push the project name off the line.
    expect(shell).toMatch(/\n\.titlebar-title \{[^}]*align-items: center;/);
  });

  it('frames the workspace as one raised inset card beside a canvas sidebar', () => {
    const card = ruleBlock('.app::before') ?? '';
    expect(card).toMatch(/grid-column:\s*2;/);
    expect(card).toMatch(/grid-row:\s*1 \/ -1;/);
    expect(card).toMatch(/background:\s*rgb\(var\(--rgb-s1\)\);/);
    expect(card).toMatch(/border-radius:\s*var\(--inset-radius\);/);
    expect(card).toMatch(/pointer-events:\s*none;/);
    expect(ruleBlock('.app')).toMatch(/background:\s*rgb\(var\(--rgb-deep\)\);/);
    expect(stylesCss).toMatch(/\.app > \.titlebar,\s*\.app > \.workbench \{ display: contents; \}/);
    expect(ruleBlock('.app > .workbench > .detail')).toMatch(/grid-column:\s*2;/);
    expect(ruleBlock('.app > .footer-stack')).toMatch(/grid-row:\s*5;/);
  });

  it('keeps the workspace save notice, update notice and footer in their own rows inside the card', () => {
    const shell = stylesCss.slice(stylesCss.lastIndexOf('/* -------- Grid: sidebar | inset card'));
    const app = shell.match(/\n\.app \{([^}]*)\}/)![1];
    // titlebar, workbench, save notice, update notice, footer: the same rows as main.
    expect(app).toMatch(/grid-template-rows: var\(--titlebar-h\) minmax\(0, 1fr\) auto auto auto;/);
    const rows: Array<[string, number]> = [
      ['.app > .workspace-save-notice', 3],
      ['.app > .update-banner', 4],
      ['.app > .footer-stack', 5],
    ];
    for (const [selector, row] of rows) {
      const block = ruleBlock(selector) ?? '';
      expect(block, selector).toMatch(/grid-column:\s*2;/);
      expect(block, selector).toMatch(new RegExp(`grid-row:\\s*${row};`));
    }
  });

  it('keeps the rim around the card the same width on every side, sidebar open or collapsed', () => {
    const shell = stylesCss.slice(stylesCss.lastIndexOf('/* -------- Grid: sidebar | inset card'));
    const block = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return shell.match(new RegExp(`(^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 's'))?.[2] ?? '';
    };
    // The sidebar column closes to nothing, and the brand cell goes with it.
    expect(block('.app[data-sidebar="collapsed"]')).toMatch(/grid-template-columns:\s*0 minmax\(0, 1fr\);/);
    expect(block('.app[data-sidebar="collapsed"] > .titlebar > .titlebar-sidebar')).toMatch(/display:\s*none;/);
    const gap = 'var\\(--inset-gap\\)';
    expect(ruleBlock('.app::before')).toMatch(new RegExp(`margin:\\s*${gap} ${gap} ${gap} 0;`));
    // Collapsed, no sidebar stands at the left, so the rim closes there too and
    // the card keeps its border and rounded corners.
    const card = block('.app[data-sidebar="collapsed"]::before');
    expect(card).toMatch(/margin-left:\s*var\(--inset-gap\);/);
    expect(shell).not.toMatch(/border(-top|-bottom)?-left-(width|radius):\s*0;/);
    const rows = [
      '.app[data-sidebar="collapsed"] > .titlebar > .titlebar-workspace',
      '.app[data-sidebar="collapsed"] > .workbench > .detail',
      '.app[data-sidebar="collapsed"] > .workspace-save-notice',
      '.app[data-sidebar="collapsed"] > .update-banner',
      '.app[data-sidebar="collapsed"] > .footer-stack',
    ];
    // Content sits just inside the card's 1px border.
    expect(shell).toContain(`${rows.join(',\n')} {\n  margin-left: calc(var(--inset-gap) + 1px);\n}`);
  });

  it('names the active project and its branch in the header and the selector', () => {
    const source = mainJs.match(/function renderWorkspaceTitle\(\) \{[\s\S]*?\n  \}/)?.[0];
    expect(source).toBeDefined();
    const select = {
      title: '',
      attributes: {} as Record<string, string>,
      setAttribute(name: string, value: string) { this.attributes[name] = value; },
      removeAttribute(name: string) { delete this.attributes[name]; },
    };
    const text = () => ({ textContent: '', hidden: false });
    const elements = {
      'titlebar-title-project': text(),
      'titlebar-title-branch': text(),
      'project-select-name': text(),
      'project-select-filter': text(),
      'project-select-more': text(),
      'project-select-branch': text(),
      'project-select': select,
    };
    let project: Record<string, unknown> | null = null;
    let worktree: Record<string, unknown> | null = null;
    const state = { projects: [] as Array<Record<string, unknown>> };
    const settings = { projectFilter: [] as string[] };
    const render = Function(
      'document', 'activeProject', 'selectedWorktree', 'state', 'settings', 'PsycheSessions',
      `"use strict"; return (${source});`,
    )(
      { getElementById: (id: keyof typeof elements) => elements[id] ?? null },
      () => project,
      () => worktree,
      state,
      settings,
      projectFilters,
    ) as () => void;

    // With no project the selector is a plain button that adds one.
    render();
    expect(elements['titlebar-title-project'].textContent).toBe('Workspace');
    expect(elements['project-select-name'].textContent).toBe('Add project');
    expect(elements['titlebar-title-branch'].hidden).toBe(true);
    expect(elements['project-select-branch'].hidden).toBe(true);
    expect(select.title).toBe('Add a project from GitHub or a folder (⌘O)');
    expect(select.attributes).toEqual({});

    project = { name: 'open-sesame', root: '/repo/open-sesame' };
    worktree = { branch: 'refs/heads/main' };
    state.projects = [project];
    render();
    expect(elements['titlebar-title-project'].textContent).toBe('open-sesame');
    expect(elements['project-select-name'].textContent).toBe('open-sesame');
    expect(elements['titlebar-title-branch']).toEqual({ textContent: 'main', hidden: false });
    expect(elements['project-select-branch']).toEqual({ textContent: 'main', hidden: false });
    expect(elements['project-select-filter'].textContent).toBe('open-sesame');
    expect(elements['project-select-more'].hidden).toBe(true);
    expect(select.title).toBe('Showing open-sesame');
    expect(select.attributes).toEqual({ 'aria-haspopup': 'menu' });

    // Beside the sidebar it says which projects are listed, not which is active.
    state.projects = [{ name: 'coven', root: '/repo/coven' }, project, { name: 'familiars', root: '/repo/familiars' }];
    render();
    expect(elements['project-select-filter'].textContent).toBe('All projects');
    settings.projectFilter = ['/repo/coven', '/repo/open-sesame'];
    render();
    expect(elements['project-select-filter'].textContent).toBe('coven');
    expect(elements['project-select-more']).toEqual({ textContent: '+1', hidden: false });
    expect(select.title).toBe('Showing coven, open-sesame');
    expect(elements['project-select-name'].textContent).toBe('open-sesame');

    worktree = { branch: null };
    render();
    expect(elements['titlebar-title-branch'].hidden).toBe(true);
    expect(elements['project-select-branch'].hidden).toBe(true);
    expect(indexHtml).toMatch(/<h1 class="titlebar-title" id="titlebar-title"[^>]*>/);
  });

  it('ignores commented declarations when matching custom properties', () => {
    expect(customProperty('/* --accent: #111111; */', '--accent')).toBeNull();
    expect(
      customProperty('/* --accent: #111111; */ --accent: #222222;', '--accent'),
    ).toBe('#222222');
  });

  it('declares the Dia shell surface tokens in :root', () => {
    expect(stylesCss).toContain(
      '--sidebar-surface: rgba(var(--rgb-deep), calc(var(--bg-opacity) * 0.55));',
    );
    expect(stylesCss).toContain(
      '--workspace-surface: rgba(var(--rgb-deep), calc(var(--bg-opacity) * 0.72));',
    );
    expect(stylesCss).toContain('--workspace-radius: 18px;');
  });

  it('keeps the shared titlebar/workspace seam borderless', () => {
    expect(stylesCss).not.toMatch(/\.titlebar\s*\{[^}]*border-bottom\s*:/s);
  });

  it('tiles panes on hairlines and marks focus with the header edge alone', () => {
    const shell = stylesCss.slice(stylesCss.indexOf('/* -------- Panes: tiled, hairline, focus by edge'));
    // Edge to edge with no frame of their own: the divider draws the one 1px
    // rule two panes share.
    expect(shell).toContain('.app .terminal-host { padding: 0; gap: 1px; --pane-head-h: 30px; --pane-foot-h: 22px; }');
    expect(shell).toMatch(/\.app \.terminal-pane\.focused \{[^}]*border-radius: 0;[^}]*box-shadow: none;/);
    expect(shell).toMatch(/\.terminal-pane-divider \{[^}]*center \/ 100% 1px no-repeat;/);
    // Status and attention are drawn inside the pane so they never double the seam.
    expect(shell).toMatch(/:not\(\.needs-attention\) \{\s*box-shadow: inset 2px 0 0 rgba\(var\(--pane-status-rgb\), 0\.6\);/);
    expect(shell).toMatch(/\.terminal-pane\.focused\.needs-attention \{\s*box-shadow: inset 0 0 0 1px rgba\(251, 191, 36, 0\.45\);/);
    // Every pane stays equally clear. The one thing focus adds is the fine edge
    // along the top of the header, so no rule may restyle an unfocused pane.
    expect(shell).toMatch(/\.terminal-pane\.focused:not\(\.needs-attention\) \.terminal-pane-header::before \{[^}]*height: 1px;/);
    expect(stylesCss).not.toMatch(/\.terminal-pane:not\(\.focused\)/);
    expect(stylesCss).not.toMatch(/\.terminal-pane\.focused \.terminal-pane-(?:glyph|title|body|footer)/);
  });

});
