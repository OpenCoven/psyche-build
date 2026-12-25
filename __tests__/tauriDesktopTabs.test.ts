import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { desktopCargoPin } from './support/dependencyPins.js';
import { readDesktopCommandSurface } from './support/desktopCompositionRoot.js';
import { desktopSourceDefining } from './support/desktopRustSurface.js';

const repoRoot = process.cwd();
const mainJs = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/main.js'),
  'utf8',
).replace(/\r\n/g, '\n');
const stylesCss = readFileSync(join(repoRoot, 'native/desktop/psyche-build-tauri/web/styles.css'), 'utf8');
const tauriLib = readDesktopCommandSurface();

/**
 * The command surface plus the modules that own process termination.
 *
 * #197 slice 3 split this across files: the terminator, identity types and
 * platform kill paths into `pty_process.rs`, then the reader cancellation and
 * exit shutdown into `pty_reader.rs`. The assertions below describe one
 * end-to-end sequence, so they legitimately span all three.
 *
 * Each module is resolved by a function it defines rather than by a path, so
 * a later slice moving these again does not read as the sequence disappearing.
 */
/** The command surface plus the module that owns PTY start and attach. */
const ptyStartSurface = [tauriLib, desktopSourceDefining('register_pty_client')].join('\n');

const ptyTerminationSurface = [
  tauriLib,
  desktopSourceDefining('verified_unix_process_groups'),
  desktopSourceDefining('pump_pty_reader'),
  desktopSourceDefining('register_pty_client'),
].join('\n');
const nativeFocus = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/src/browser_focus.rs'),
  'utf8',
).replace(/\r\n/g, '\n');
const tauriBuild = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/build.rs'),
  'utf8',
);
const defaultCapability = JSON.parse(readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/capabilities/default.json'),
  'utf8',
));
const browserShortcutCapabilityPath = join(
  repoRoot,
  'native/desktop/psyche-build-tauri/src-tauri/capabilities/browser-app-shortcuts.json',
);
const browserShortcutCapability = existsSync(browserShortcutCapabilityPath)
  ? JSON.parse(readFileSync(browserShortcutCapabilityPath, 'utf8'))
  : null;
const browserTitleCapabilityPath = join(
  repoRoot,
  'native/desktop/psyche-build-tauri/src-tauri/capabilities/browser-title-reporting.json',
);
const browserTitleCapability = existsSync(browserTitleCapabilityPath)
  ? JSON.parse(readFileSync(browserTitleCapabilityPath, 'utf8'))
  : null;
const mainRuntimeDiagnosticsCapabilityPath = join(
  repoRoot,
  'native/desktop/psyche-build-tauri/src-tauri/capabilities/main-runtime-diagnostics.json',
);
const mainRuntimeDiagnosticsCapability = existsSync(mainRuntimeDiagnosticsCapabilityPath)
  ? JSON.parse(readFileSync(mainRuntimeDiagnosticsCapabilityPath, 'utf8'))
  : null;
const mainUpdateCheckCapabilityPath = join(
  repoRoot,
  'native/desktop/psyche-build-tauri/src-tauri/capabilities/main-update-check.json',
);
const mainUpdateCheckCapability = existsSync(mainUpdateCheckCapabilityPath)
  ? JSON.parse(readFileSync(mainUpdateCheckCapabilityPath, 'utf8'))
  : null;
const debugRuntimeStressCapabilityPath = join(
  repoRoot,
  'native/desktop/psyche-build-tauri/src-tauri/capabilities/debug/main-runtime-render-stress.json',
);
const debugRuntimeStressCapability = existsSync(debugRuntimeStressCapabilityPath)
  ? JSON.parse(readFileSync(debugRuntimeStressCapabilityPath, 'utf8'))
  : null;
const tauriCargo = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/Cargo.toml'),
  'utf8'
);
const platformMod = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/src/platform/mod.rs'),
  'utf8'
);
const macosPlatform = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/src/platform/macos.rs'),
  'utf8'
);
const indexHtml = readFileSync(join(repoRoot, 'native/desktop/psyche-build-tauri/web/index.html'), 'utf8');
const runtimeBundle = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/runtime.bundle.js'),
  'utf8',
);
const tauriConfig = JSON.parse(
  readFileSync(join(repoRoot, 'native/desktop/psyche-build-tauri/src-tauri/tauri.conf.json'), 'utf8')
);
const forbiddenContextualTabFn = new RegExp(`function\\s+${'createContextual' + 'Tab'}\\(\\)`);
const forbiddenBrowserNewTabShortcut = new RegExp(`${'browser:shortcut-' + 'new' + '-tab'}`);

function browserShortcutInjectionSource() {
  const start = tauriLib.indexOf('fn browser_shortcut_initialization_script(');
  const end = tauriLib.indexOf('\n}\n', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return tauriLib.slice(start, end + 2);
}

function registeredAppCommands() {
  const match = tauriLib.match(
    /tauri::generate_handler!\[(?<commands>[\s\S]*?)\];/,
  );
  expect(match?.groups?.commands).toBeTruthy();
  return match!.groups!.commands
    .replace(/#\[cfg\([^\]]+\)\]\s*/g, '')
    .split(',')
    .map((command) => command.trim())
    .filter(Boolean);
}

function manifestAppCommands(name = 'APP_COMMANDS') {
  const match = tauriBuild.match(
    new RegExp(`const ${name}:\\s*&\\[&str\\]\\s*=\\s*&\\[(?<commands>[\\s\\S]*?)\\]\\s*;`),
  );
  expect(match?.groups?.commands).toBeTruthy();
  return Array.from(match!.groups!.commands.matchAll(/"([^"]+)"/g), ([, command]) => command);
}

function browserShortcutListenerBlock(name: string) {
  const start = mainJs.indexOf(`listen("${name}", function () {`);
  const end = mainJs.indexOf('}).catch(function () {});', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return mainJs.slice(start, end + '}).catch(function () {});'.length);
}

describe('Tauri desktop tab shortcuts', () => {
  it('routes Command+T to terminal panes globally', () => {
    expect(mainJs).toMatch(/async function createTerminalPane\(\)/);
    // Limit the ordered checks to this function. Later worktree and project
    // guards in the rest of main.js cause excessive regex backtracking.
    const creation = mainJs.match(/^  async function createTerminalPane\(\)\s*\{[\s\S]*?^  \}/m);
    expect(creation).not.toBeNull();
    expect(creation?.[0]).toMatch(
      /async function createTerminalPane\(\)\s*\{[\s\S]*var project = activeProject\(\);[\s\S]*if \(!project \|\| !project\.root\)\s*\{[\s\S]*setStatus\("Open a project before starting a terminal", "warn"\);[\s\S]*return null;[\s\S]*\}[\s\S]*if \(project\.closing\)\s*\{[\s\S]*setStatus\(project\.name \+ " is closing; wait before starting a terminal", "warn"\);[\s\S]*return null;[\s\S]*\}[\s\S]*var worktree = selectedWorktree\(project\);[\s\S]*if \(!worktree \|\| !worktree\.path\)\s*\{[\s\S]*setStatus\("Select an available worktree before starting a terminal", "warn"\);[\s\S]*return null;[\s\S]*\}[\s\S]*await showTerminalView\(\)[\s\S]*return spawnShellThread\(project\);[\s\S]*\}/
    );
    expect(mainJs).toMatch(
      /String\(e\.key\)\.toLowerCase\(\)\s*===\s*"t"[\s\S]*e\.preventDefault\(\);[\s\S]*await createTerminalPane\(\);/
    );
    expect(mainJs).not.toMatch(forbiddenContextualTabFn);
    expect(mainJs).not.toMatch(
      /if\s*\(\s*String\(e\.key\)\.toLowerCase\(\)\s*===\s*"t"\s*\)\s*\{[^}]*openBlankBrowserTab\(\)/
    );
  });

  it('overlays the dirty dot and close control without reflowing the file tab', () => {
    expect(mainJs).toContain('item.className = "file-tab-item"');
    expect(stylesCss).toMatch(/\.file-tab-item \{[^}]*position: relative;[^}]*flex: 0 0 auto;/);
    expect(stylesCss).toMatch(/\.file-tab-item > \.tab \{[^}]*padding-right: 34px;/);
    expect(stylesCss).toMatch(/\.tab \.dot \{[^}]*position: absolute/);
    expect(stylesCss).toMatch(/\.file-tab-item > \.close \{[^}]*position: absolute/);
    expect(stylesCss).toContain('.file-tab-item:hover > .close { opacity: 1; }');
    expect(stylesCss).toContain('.file-tab-item:hover .dot { opacity: 0; }');
  });

  it('closes a file tab on middle click', () => {
    expect(mainJs).toMatch(
      /addEventListener\("auxclick",[\s\S]*e\.button !== 1[\s\S]*closeFileTab\(file\.id\)/
    );
  });

  it('fades the strip edges only while it actually overflows', () => {
    expect(mainJs).toMatch(
      /function syncTabStripOverflow\(\)[\s\S]*scrollWidth > tabStripEl\.clientWidth \+ 1[\s\S]*toggle\("is-overflowing"/
    );
    expect(mainJs).toMatch(/function scrollActiveTabIntoView\(\)[\s\S]*scrollIntoView/);
    // Refreshing the strip and resizing the window both re-measure on the
    // shared keyed frame lane.
    expect(mainJs).toContain('scheduleTabMeasurements(true);');
    expect(mainJs).toContain('scheduleTabMeasurements();');
    expect(stylesCss).toMatch(/\.tab-strip\.is-overflowing \{[^}]*mask-image/);
    expect(stylesCss).not.toMatch(/\.tab-strip \{[^}]*[^.]mask-image/);
  });

  it('lets embedded browser webviews forward exact T/F and meta-shift K app shortcuts', () => {
    const injection = browserShortcutInjectionSource();
    const invokeCapture = injection.indexOf('var invoke = core.invoke;');
    const promiseCapture = injection.indexOf('var promiseThen = Promise.prototype.then;');
    const lowercaseCapture = injection.indexOf(
      'var stringToLowerCase = String.prototype.toLowerCase;',
    );
    const listener = injection.indexOf('window.addEventListener("keydown", function(event) {');
    const trustedGuard = injection.indexOf('event.isTrusted !== true');
    const repeatGuard = injection.indexOf('event.repeat');
    const preventDefault = injection.indexOf('event.preventDefault();');
    const invokeCall = injection.indexOf('"browser_app_shortcut"');

    expect(invokeCapture).toBeGreaterThanOrEqual(0);
    expect(promiseCapture).toBeGreaterThanOrEqual(0);
    expect(lowercaseCapture).toBeGreaterThanOrEqual(0);
    expect(invokeCapture).toBeLessThan(listener);
    expect(promiseCapture).toBeLessThan(listener);
    expect(lowercaseCapture).toBeLessThan(listener);
    expect(trustedGuard).toBeGreaterThan(listener);
    expect(repeatGuard).toBeGreaterThan(listener);
    expect(trustedGuard).toBeLessThan(preventDefault);
    expect(repeatGuard).toBeLessThan(preventDefault);
    expect(preventDefault).toBeLessThan(invokeCall);
    expect(injection).toContain('reflectApply(invoke, core, [');
    expect(injection).toContain('shortcut = "terminal-pane"');
    // New sessions are shells only: ⌘D and ⌃D stay with the page.
    expect(injection).not.toContain('agent-pane');
    expect(injection).not.toContain('key === "d"');
    expect(injection).toContain('shortcut = "composer"');
    expect(injection).toContain('shortcut = "composer-toggle"');
    expect(injection).toContain('url: location.href');
    expect(injection).toContain('secret: secret');
    expect(injection).toContain('reflectApply(promiseThen, pending, [');
    expect(injection).toContain('secret = nextSecret;');
    expect(injection).not.toMatch(/emit\("browser:shortcut-(terminal-pane|agent-pane|composer)"/);
    expect(tauriLib).toContain('"browser_report_title"');
    expect(tauriLib).toContain('"browser:title"');
    expect(tauriLib).not.toContain('browser_focus_initialization_script');
    expect(tauriLib).not.toContain('focusNonce');
    expect(nativeFocus).toContain('emit_to("main", "browser:focus", payload)');
    expect(nativeFocus).toContain('emit_to("main", "browser:route", payload)');
    expect(tauriLib).not.toContain(
      'navigationToken: window.__PSYCHE_BROWSER_NAVIGATION_TOKEN__ || null',
    );
    expect(tauriLib).not.toContain('__PSYCHE_BROWSER_FOCUS_IDENTITY__');
    expect(tauriLib).not.toMatch(forbiddenBrowserNewTabShortcut);
    // Native never sends a new-tab shortcut, so the page keeps no listener for one.
    expect(mainJs).not.toMatch(forbiddenBrowserNewTabShortcut);
    expect(injection).toContain(
      'var key = event.key ? reflectApply(stringToLowerCase, event.key, []) : "";',
    );
    expect(injection).toContain('var primary = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;');
    expect(injection).toContain('if ((event.metaKey || event.ctrlKey) && key === "t") {');
    expect(injection).not.toContain('if (primary && key === "t") {');
    expect(injection).toContain('else if (primary && key === "f") {');
    expect(injection).not.toContain('key === "p"');
    // ⌘⇧K is meta-only so ⌃K and plain ⌘K stay the page's own shortcuts.
    expect(injection).not.toContain('(primary && key === "k")');
    expect(injection).toContain('event.metaKey && !event.ctrlKey && !event.altKey && event.shiftKey && key === "k"');
    expect(injection).toContain('function(initialSecret)');
    expect(tauriLib).toMatch(/\.initialization_script\(shortcut_script\)/);
    const ensureBrowserStart = tauriLib.indexOf('fn ensure_browser(');
    const ensureBrowserEnd = tauriLib.indexOf('\n}\n', ensureBrowserStart);
    const ensureBrowser = tauriLib.slice(ensureBrowserStart, ensureBrowserEnd);
    expect(ensureBrowser).not.toContain('window.addEventListener("keydown"');
    expect(browserShortcutListenerBlock("browser:shortcut-terminal-pane")).toContain('createTerminalPane();');
    // New sessions are shells only, so the page ignores the agent shortcut.
    expect(mainJs).not.toContain('browser:shortcut-agent-pane');
    const composerListener = browserShortcutListenerBlock("browser:shortcut-composer");
    expect(composerListener).toContain('commandInput.focus();');
    expect(composerListener).toContain('openPalette("/", true);');
  });

  it('registers a caller-bound allowlisted browser shortcut command', () => {
    expect(tauriLib).toMatch(
      /#\[tauri::command\]\s*fn browser_app_shortcut\(\s*webview:\s*tauri::Webview,\s*authorizations:\s*State<'_, BrowserShortcutAuthorizations>,\s*shortcut:\s*String,\s*url:\s*String,\s*secret:\s*String,\s*\)\s*->\s*Result<String,\s*String>/,
    );
    expect(tauriLib).toMatch(
      /fn resolve_browser_app_shortcut\([^)]*label:\s*&str[^)]*shortcut:\s*&str[^)]*\)[\s\S]*label\.starts_with\(BROWSER_LABEL_PREFIX\)/,
    );
    expect(tauriLib).toMatch(/"terminal-pane"\s*=>\s*Ok\("browser:shortcut-terminal-pane"\)/);
    expect(tauriLib).not.toContain('browser:shortcut-agent-pane');
    expect(tauriLib).toMatch(/"composer"\s*=>\s*Ok\("browser:shortcut-composer"\)/);
    expect(tauriLib).toMatch(/"composer-toggle"\s*=>\s*Ok\("browser:shortcut-composer-toggle"\)/);
    expect(tauriLib).toMatch(/unknown browser app shortcut/);

    const commandStart = tauriLib.indexOf('fn browser_app_shortcut(');
    const commandEnd = tauriLib.indexOf('\n}\n', commandStart);
    expect(commandStart).toBeGreaterThanOrEqual(0);
    expect(commandEnd).toBeGreaterThan(commandStart);
    const command = tauriLib.slice(commandStart, commandEnd);
    expect(command).toContain('webview.label()');
    expect(command).toContain('label: webview.label().to_string()');
    expect(command).not.toMatch(/\blabel:\s*String/);
    const authorizationIndex = command.indexOf('.authorize_and_rotate(');
    const focusIndex = command.indexOf('.set_focus()');
    const emitIndex = command.indexOf('.emit_to(');
    expect(authorizationIndex).toBeGreaterThanOrEqual(0);
    expect(focusIndex).toBeGreaterThanOrEqual(0);
    expect(focusIndex).toBeGreaterThan(authorizationIndex);
    expect(emitIndex).toBeGreaterThan(focusIndex);
    expect(command).toMatch(/\.emit_to\(\s*"main"/);
    expect(command).not.toMatch(/\.emit\(/);
    expect(command).toContain('random_browser_shortcut_secret');

    expect(tauriLib).toMatch(
      /tauri::generate_handler!\[[\s\S]*browser_app_shortcut,[\s\S]*\]/,
    );
  });

  it('keeps the explicit app manifest synchronized with every registered command', () => {
    expect(tauriBuild).toContain('tauri_build::Attributes');
    expect(manifestAppCommands()).toEqual(registeredAppCommands());
  });

  it('keeps an autogenerated allow and deny permission for every registered command', () => {
    for (const command of registeredAppCommands()) {
      const permission = readFileSync(
        join(
          repoRoot,
          'native/desktop/psyche-build-tauri/src-tauri/permissions/autogenerated',
          `${command}.toml`,
        ),
        'utf8',
      );
      const identifier = command.replaceAll('_', '-');
      expect(permission).toContain(`identifier = "allow-${identifier}"`);
      expect(permission).toContain(`commands.allow = ["${command}"]`);
      expect(permission).toContain(`identifier = "deny-${identifier}"`);
      expect(permission).toContain(`commands.deny = ["${command}"]`);
    }
  });

  it('keeps diagnostics restricted to the main app webview while browsers stay narrowly scoped', () => {
    const generatedPermissions = registeredAppCommands().map(
      (command) => `allow-${command.replaceAll('_', '-')}`,
    );
    const mainWindowPermissions = defaultCapability.permissions.filter(
      (permission: string) => !permission.includes(':'),
    );
    expect(defaultCapability).toMatchObject({
      identifier: 'default',
      windows: ['main'],
      permissions: expect.arrayContaining([
        'core:default',
        'core:window:allow-start-dragging',
        'clipboard-manager:allow-write-text',
        'opener:allow-open-url',
        'opener:allow-reveal-item-in-dir',
        'opener:default',
        'dialog:default',
        'dialog:allow-open',
      ]),
    });
    expect(defaultCapability.permissions).not.toContain('allow-runtime-diagnostics');
    expect(defaultCapability.permissions).not.toContain('allow-runtime-process-metrics');

    expect(mainRuntimeDiagnosticsCapability).toEqual({
      $schema: '../gen/schemas/macOS-schema.json',
      identifier: 'main-runtime-diagnostics',
      description: 'Allows only the main app webview to access runtime diagnostics',
      local: true,
      webviews: ['main'],
      permissions: [
        'allow-runtime-diagnostics',
        'allow-runtime-process-metrics',
      ],
    });
    expect(mainRuntimeDiagnosticsCapability.permissions).toHaveLength(2);
    expect(mainRuntimeDiagnosticsCapability.windows).toBeUndefined();

    // The notify-only update status is readable only by the main webview,
    // never by an embedded browser, and never through the default capability.
    expect(mainUpdateCheckCapability).toMatchObject({
      identifier: 'main-update-check',
      local: true,
      webviews: ['main'],
      permissions: [
        'allow-update-status',
        'allow-update-skip-version',
        'allow-update-dismiss',
        'allow-update-set-checks-enabled',
      ],
    });
    expect(mainUpdateCheckCapability.windows).toBeUndefined();
    expect(mainUpdateCheckCapability.remote).toBeUndefined();
    for (const permission of mainUpdateCheckCapability.permissions) {
      expect(defaultCapability.permissions).not.toContain(permission);
    }
    expect(JSON.stringify(mainRuntimeDiagnosticsCapability)).not.toContain('psyche-browser-*');

    expect(debugRuntimeStressCapability).toEqual({
      $schema: '../../gen/schemas/macOS-schema.json',
      identifier: 'main-runtime-render-stress',
      description: 'Allows only the main app webview to run the debug-only rendering stress harness',
      local: true,
      webviews: ['main'],
      permissions: [
        'allow-diagnostics-spawn-fixture',
        'allow-diagnostics-cycle-window',
      ],
    });
    expect(debugRuntimeStressCapability.permissions).toHaveLength(2);
    expect(debugRuntimeStressCapability.windows).toBeUndefined();
    expect(JSON.stringify(debugRuntimeStressCapability)).not.toContain('psyche-browser-*');

    const mainAppPermissions = [
      ...mainWindowPermissions,
      ...mainRuntimeDiagnosticsCapability.permissions,
      ...mainUpdateCheckCapability.permissions,
      ...debugRuntimeStressCapability.permissions,
    ];
    expect([...mainAppPermissions].sort()).toEqual([...generatedPermissions].sort());

    expect(browserShortcutCapability).not.toBeNull();
    expect(browserShortcutCapability).toEqual({
      $schema: '../gen/schemas/macOS-schema.json',
      identifier: 'browser-app-shortcuts',
      description: 'Allows embedded browser webviews to forward approved application shortcuts',
      local: true,
      webviews: ['psyche-browser-*'],
      remote: {
        urls: ['http://*', 'https://*'],
      },
      permissions: ['allow-browser-app-shortcut', 'allow-browser-automation-result'],
    });
    expect(browserShortcutCapability.permissions).toHaveLength(2);
    expect(browserShortcutCapability.permissions).not.toContain('allow-runtime-diagnostics');
    expect(browserShortcutCapability.permissions).not.toContain('allow-runtime-process-metrics');
    expect(JSON.stringify(browserShortcutCapability)).not.toContain('core:event:allow-emit');
    expect(browserTitleCapability).toEqual({
      $schema: '../gen/schemas/macOS-schema.json',
      identifier: 'browser-title-reporting',
      description: 'Allows embedded browser webviews to report non-authoritative page titles',
      local: true,
      webviews: ['psyche-browser-*'],
      remote: {
        urls: ['http://*', 'https://*'],
      },
      permissions: ['allow-browser-report-title'],
    });
    expect(JSON.stringify(browserTitleCapability)).not.toContain('core:event:allow-emit');
  });

  it('keeps the debug stress commands and permissions out of release manifests', () => {
    const releaseCommandsMatch = tauriBuild.match(
      /#\[cfg\(not\(debug_assertions\)\)\]\s*const APP_COMMANDS:\s*&\[&str\]\s*=\s*&\[(?<commands>[^\]]*)\];/,
    );
    expect(releaseCommandsMatch?.groups?.commands?.trim()).toBe('');
    expect(tauriBuild).toContain(
      'const RELEASE_PERMISSIONS_PATH_PATTERN: &str = "./permissions/autogenerated/[!d]*.toml";',
    );
    expect(tauriBuild).toMatch(
      /#\[cfg\(not\(debug_assertions\)\)\][\s\S]*permissions_path_pattern\(RELEASE_PERMISSIONS_PATH_PATTERN\)/,
    );
    expect(tauriBuild).toContain(
      'const CAPABILITIES_PATH_PATTERN: &str = "./capabilities/*.json";',
    );
    expect(runtimeBundle).not.toMatch(/runStressPlan|buildStressPlan|WEBGL_lose_context|stress-harness/);
  });

  it('validates and authorizes the fixed native minimize/restore cycle', () => {
    expect(tauriLib).toMatch(
      /async fn diagnostics_cycle_window\([\s\S]*webview: tauri::Webview[\s\S]*ensure_trusted_pty_caller\(webview\.label\(\)\)\?;[\s\S]*state\.ensure_stress_authorized\(\)\?;[\s\S]*let window = webview\.window\(\);[\s\S]*window\s*\.minimize\(\)[\s\S]*window\s*\.unminimize\(\)[\s\S]*window\s*\.set_focus\(\)/,
    );
  });

  it('manages per-webview shortcut authorization across navigation and destruction', () => {
    expect(() => desktopCargoPin('getrandom')).not.toThrow();
    expect(tauriLib).toMatch(
      /const MIN_BROWSER_SHORTCUT_INTERVAL: Duration = Duration::from_millis\((?:75|80|90|100)\);/,
    );
    expect(tauriLib).toContain('.manage(BrowserShortcutAuthorizations::default())');
    expect(tauriLib).toMatch(
      /let initial_secret = random_browser_shortcut_secret\(\)\?;[\s\S]*\.install\(label, initial_secret\.clone\(\)\)/,
    );
    expect(tauriLib).toMatch(
      /PageLoadEvent::Started[\s\S]*\.reset\(&browser_label\)/,
    );
    expect(tauriLib).toMatch(
      /fn destroy_browser_webview[\s\S]*\.remove\(&label\)/,
    );
  });

  it('recreates browser webviews and installs native focus callbacks for each navigation', () => {
    expect(tauriLib).toMatch(/fn\s+ensure_browser[\s\S]*?->\s*Result<bool,\s*String>/);
    expect(tauriLib).toMatch(/return\s+Ok\(false\);/);
    expect(tauriLib).toMatch(/let\s+created\s*=\s*ensure_browser\(/);
    expect(tauriLib).toContain('retire_browser_webview_for_navigation(&app, &label)?;');
    expect(tauriLib).toMatch(/\.initialization_script\(shortcut_script\)[\s\S]*\.initialization_script\(title_script\)[\s\S]*\.initialization_script\(automation_source\)/);
    expect(tauriLib).toContain('install_browser_native_focus_callback(&webview, &label).await');
    const navigate = tauriLib.slice(tauriLib.indexOf('async fn browser_navigate('), tauriLib.indexOf('fn browser_set_bounds('));
    expect(navigate.match(/start_browser_navigation\(/g)).toHaveLength(1);
  });

  it('reports PTY exit codes and keeps PATH augmentation behind the platform boundary', () => {
    expect(ptyStartSurface).toMatch(/status\.ok\(\)\.map\(\|s\|\s*s\.exit_code\(\)\s+as\s+i32\)/);
    expect(tauriLib).toMatch(
      /fn\s+app_environment\(\)\s*->\s*AppEnvironment[\s\S]*?let\s+\(default_shell,\s*default_shell_args\)\s*=\s*platform::default_shell\(\);/
    );
    expect(tauriLib).toMatch(
      /fn\s+which_on_path\(binary:\s*&str\)\s*->\s*Option<String>\s*\{\s*let\s+path\s*=\s*platform::augmented_path\(\);\s*for\s+dir\s+in\s+std::env::split_paths\(&path\)/s
    );
    expect(platformMod).toMatch(
      /pub\s+fn\s+augmented_path\(\)\s*->\s*OsString\s*\{\s*target::augmented_path\(\)\s*\}/s
    );
    expect(macosPlatform).toMatch(/fn\s+augmented_path\(\)\s*->\s*OsString\s*\{/);
    expect(macosPlatform).toMatch(/let\s+mut\s+parts\s*=\s*split_and_deduplicate_paths\(&existing\);/);
    expect(macosPlatform).toMatch(/std::env::join_paths\(&parts\)\.unwrap_or\(existing\)/);
    expect(macosPlatform).toMatch(/fn\s+newest_nvm_node_bin\(/);
    expect(macosPlatform).toMatch(/apply_vibrancy/);
    expect(macosPlatform).not.toMatch(/PATH\.split\(|join\(":"\)|split\(":"\)/);
    expect(macosPlatform).not.toMatch(/\.nvm\/versions\/node\/v\d+\.\d+\.\d+\/bin/);
  });

  it('keeps Tauri backend shared-state operations grouped correctly', () => {
    // The registry moved to `pty_lifecycle` in #197 slice 3; the code that
    // *uses* it did not. This assertion is about the shared state's shape, so
    // it follows the declaration, while everything below still describes
    // `lib.rs` reaching for it.
    expect(desktopSourceDefining('live_with_generation')).toMatch(
      /static\s+PTY_LIFECYCLES:\s*Lazy<Mutex<PtyLifecycleRegistry<PtySession>>>/
    );
    expect(ptyStartSurface).not.toMatch(/static\s+STARTING_SESSIONS:/);
    expect(ptyStartSurface).toMatch(/let\s+pending_start\s*=\s*PendingPtyStart::reserve\(&thread_id\)\?/);
    expect(ptyStartSurface).toMatch(
      /pending_start\.install\(\s*PtySession\s*\{[\s\S]*?terminator:[\s\S]*?\}\s*\)/
    );
    expect(ptyStartSurface).toMatch(
      /pump\.start_worker\(move \|payload\| app_for_output\.output\(payload\)\)/
    );
    expect(ptyStartSurface).toMatch(
      /impl PtyEventSink for AppHandle\s*\{\s*fn output\b[^}]*self\.emit\("pty:data-batch", payload\)[^}]*\}\s*fn exit\b[^}]*self\.emit\("pty:exit", payload\)/
    );
    expect(ptyStartSurface).not.toMatch(/\.emit\(\s*"pty:data"/);
    expect(ptyStartSurface).toMatch(
      /let\s+\(reader_done_tx,\s*reader_done_rx\)\s*=\s*std::sync::mpsc::sync_channel\(1\);[\s\S]*?reader_done_tx\.send\(reader_result\)/
    );
    expect(ptyStartSurface).toMatch(
      /let\s+outcome\s*=\s*coordinate_exit_shutdown\(\s*&mut shutdown,\s*EXIT_DRAIN_TIMEOUT\s*\);[\s\S]*?app_for_exit\.exit\(PtyExitEvent/
    );
    expect(ptyStartSurface).not.toMatch(/data_thread\.join\(\)/);
    expect(ptyStartSurface).toMatch(
      /async\s+fn\s+pty_write[\s\S]*?pty_write_operation\(&thread_id,\s*generation\)[\s\S]*?try_acquire_owned\(\)[\s\S]*?operation_lane\.lock_owned\(\)\.await[\s\S]*?spawn_blocking/
    );
    expect(ptyStartSurface).toMatch(
      /fn\s+pty_write_operation[\s\S]*?let\s+guard\s*=\s*PTY_LIFECYCLES\.lock\(\);[\s\S]*?\.live_with_generation\(thread_id,\s*expected_generation\)[\s\S]*?Arc::clone\(&session\.writer\)[\s\S]*?Arc::clone\(&session\.operation_lane\)[\s\S]*?Arc::clone\(&session\.operation_admission\)[\s\S]*?drop\(guard\)/
    );
    expect(ptyStartSurface).toMatch(
      /fn\s+pty_write_blocking[\s\S]*?let\s+mut\s+writer\s*=\s*writer\.lock\(\);[\s\S]*?writer\.write_all\(&bytes\)[\s\S]*?writer\.flush\(\)/
    );
    expect(ptyStartSurface).toMatch(
      /app_for_exit\.exit\(PtyExitEvent[\s\S]*?generation:\s*exit_token\.generation[\s\S]*?PTY_LIFECYCLES\.lock\(\)\.finish_exit\(&exit_token\)/
    );
    expect(ptyStartSurface).toMatch(/fn\s+agent_skill_source_rank\(source:\s*&str\)\s*->\s*u8/);
    expect(ptyStartSurface).toMatch(/"project"\s*=>\s*0,[\s\S]*?"user"\s*=>\s*1,[\s\S]*?"plugin"\s*=>\s*2/);
    expect(ptyStartSurface).toMatch(
      /out\.sort_by\(\|a,\s*b\|\s*\{[\s\S]*?a\.name[\s\S]*?\.cmp\(&b\.name\)[\s\S]*?\.then\(a\.kind\.cmp\(&b\.kind\)\)[\s\S]*?agent_skill_source_rank\(&a\.source\)\.cmp\(&agent_skill_source_rank\(&b\.source\)\)[\s\S]*?\.then\(a\.source\.cmp\(&b\.source\)\)/
    );
    expect(ptyStartSurface).toMatch(/out\.dedup_by\(\|a,\s*b\|\s*a\.name\s*==\s*b\.name\s*&&\s*a\.kind\s*==\s*b\.kind\)/);
    expect(ptyStartSurface).not.toMatch(/let\s+_\s*=\s*app\.get_webview_window\("main"\);/);
  });

  it('delivers batched PTY output to the matching terminal thread', () => {
    expect(mainJs).toMatch(
      /listen\("pty:data-batch",\s*function\s*\(event\)[\s\S]*?var\s+payload\s*=\s*event\.payload\s*\|\|\s*\{\};[\s\S]*?if\s*\(!payload\.threadId\)\s*return;[\s\S]*?var\s+thread\s*=\s*findThread\(payload\.threadId\);[\s\S]*?if\s*\(!isLiveThread\(thread\)\)\s*return;[\s\S]*?if\s*\(!thread\.terminalController\s*\|\|\s*!thread\.terminalController\.receive\(payload\)\)\s*return;[\s\S]*?var\s+bytes\s*=\s*ptyRuntime\.decodePtyBatchBytes\(payload\);/,
    );
    // The client refuses and reports a batch without output; dropping it here would hide that.
    expect(mainJs).not.toMatch(/typeof\s+payload\.bytesBase64/);
    expect(mainJs).not.toMatch(/listen\("pty:data",/);
    expect(mainJs).toMatch(
      /window\.PsycheRuntime[\s\S]*typeof window\.PsycheRuntime\.createTerminalPaneController !== "function"/,
    );
    expect(tauriLib).toMatch(
      /fn\s+pty_ack\([\s\S]*?webview:\s*tauri::Webview,[\s\S]*?ensure_trusted_pty_caller\(webview\.label\(\)\)\?;[\s\S]*?pty_ack_inner\(thread_id,\s*sequence,\s*generation\)[\s\S]*?fn\s+pty_ack_inner\(\s*thread_id:\s*String,\s*sequence:\s*u64,[\s\S]*?generation:\s*Option<u64>[\s\S]*?clone_live_pty_pump\(&thread_id,\s*generation\)\?[\s\S]*?pump\.acknowledge\(sequence\)/,
    );
    expect(tauriLib).toMatch(/generate_handler!\[[\s\S]*?pty_ack,/);
  });

  it('queries and validates the current Unix PTY foreground group before bounded escalation', () => {
    expect(ptyTerminationSurface).toMatch(/portable_pty::\{[^}]*ChildKiller/);
    expect(ptyTerminationSurface).toMatch(/child\.clone_killer\(\)/);
    expect(ptyTerminationSurface).toMatch(/child\.process_id\(\)/);
    expect(ptyTerminationSurface).toMatch(/master\.process_group_leader\(\)/);
    expect(ptyTerminationSurface).toContain('master.as_raw_fd()');
    expect(ptyTerminationSurface).toContain('libc::tcgetpgrp');
    expect(ptyTerminationSurface).toContain('libc::tcgetsid');
    expect(ptyTerminationSurface).toContain('libc::getsid');
    expect(ptyTerminationSurface).toContain('libc::getpgid');
    expect(ptyTerminationSurface).toMatch(/libc::SIGHUP[\s\S]*libc::SIGCONT[\s\S]*libc::SIGKILL/);
    expect(ptyTerminationSurface).not.toContain('UNIX_PTY_TERMINATION_GRACE');
    expect(ptyTerminationSurface).toMatch(
      /for\s+signal\s+in\s+\[libc::SIGHUP,\s*libc::SIGCONT,\s*libc::SIGKILL\][\s\S]*?observe_termination\([^)]*identity[^)]*\)[\s\S]*?verified_unix_process_groups/
    );
    expect(ptyTerminationSurface).toContain('original_session');
    expect(ptyTerminationSurface).toContain('original_group');
    expect(ptyTerminationSurface).toMatch(/reader_cancellation\.cancel\(\)/);
  });

  it('disables the Unix raw-PID fallback before the exit watcher can wait or reap', () => {
    expect(ptyTerminationSurface).toMatch(
      /fn\s+wait_for_child<[^>]+>[\s\S]*?disable_pid_fallback_before_wait\(\);[\s\S]*?wait\(\)/
    );
    const watcherStart = ptyTerminationSurface.indexOf('let exit_terminator = terminator;');
    const waitStart = ptyTerminationSurface.indexOf('exit_terminator.wait_for_child(|| child.wait())', watcherStart);
    const shutdownStart = ptyTerminationSurface.indexOf('PtyExitShutdown::new(', waitStart);
    expect(watcherStart).toBeGreaterThanOrEqual(0);
    expect(waitStart).toBeGreaterThan(watcherStart);
    expect(shutdownStart).toBeGreaterThan(waitStart);
  });

  it('delegates Windows process-tree termination to the vendored PTY child killer', () => {
    expect(tauriCargo).not.toMatch(
      /\[target\.'cfg\(windows\)'\.dependencies\][\s\S]*windows-sys/
    );
    expect(ptyTerminationSurface).not.toContain('AssignProcessToJobObject');
    expect(ptyTerminationSurface).not.toContain('CreateJobObjectW');
    expect(ptyTerminationSurface).not.toContain('TerminateJobObject');
    expect(ptyTerminationSurface).not.toContain('TerminateProcess');
    expect(ptyTerminationSurface).toMatch(
      /struct\s+WindowsProcessTreeKiller\s*\{[\s\S]*?killer:\s*Mutex<Box<dyn ChildKiller \+ Send \+ Sync>>/
    );
    expect(ptyTerminationSurface).toMatch(
      /fn\s+terminate_platform_process\(\s*process_tree:\s*&WindowsProcessTreeKiller[\s\S]*?process_tree\.terminate\(\)\?;[\s\S]*?PtyTerminationOutcome::ProcessTree/
    );

    const windowsStart = ptyTerminationSurface.search(
      /#\[cfg\(windows\)\]\r?\nfn terminate_platform_process/,
    );
    expect(windowsStart).toBeGreaterThanOrEqual(0);
    const windowsEnd = ptyTerminationSurface.indexOf('\n#[cfg', windowsStart + 1);
    const windowsTermination = ptyTerminationSurface.slice(
      windowsStart,
      windowsEnd === -1 ? undefined : windowsEnd
    );
    expect(windowsTermination).toContain('process_tree.terminate()');
    expect(windowsTermination).not.toContain('killer.kill()');
    expect(windowsTermination).not.toContain('libc::');

    const stopStart = ptyTerminationSurface.indexOf('fn terminate_pty_session(');
    const stopEnd = ptyTerminationSurface.indexOf('\npub fn recent_pty_transport_snapshot', stopStart);
    const stopSource = ptyTerminationSurface.slice(stopStart, stopEnd);
    expect(stopSource.indexOf('session.terminator.terminate()')).toBeGreaterThanOrEqual(0);
    expect(stopSource.indexOf('drop(session)')).toBeGreaterThan(
      stopSource.indexOf('session.terminator.terminate()')
    );

    const shutdownHooksStart = ptyTerminationSurface.indexOf('impl ExitShutdownHooks for PtyExitShutdown');
    const timeoutStart = ptyTerminationSurface.indexOf('fn terminate_process(&mut self)', shutdownHooksStart);
    const timeoutEnd = ptyTerminationSurface.indexOf('fn abandon_terminated_threads', timeoutStart);
    const timeoutSource = ptyTerminationSurface.slice(timeoutStart, timeoutEnd);
    expect(timeoutSource.indexOf('self.terminator.terminate()')).toBeGreaterThanOrEqual(0);
    expect(timeoutSource.indexOf('self.begin_matching_exit()')).toBeGreaterThan(
      timeoutSource.indexOf('self.terminator.terminate()')
    );
  });

  it('keeps the Tauri app CSP free of broad unsafe allowances', () => {
    const csp = tauriConfig.app.security.csp as string;
    expect(csp).toMatch(/style-src\s+'self'/);
    expect(csp).toMatch(/script-src\s+'self'/);
    expect(csp).not.toMatch(/'unsafe-inline'|'unsafe-eval'/);
    expect(indexHtml).not.toMatch(/\sstyle=/);
    expect(mainJs).not.toMatch(/style\.cssText/);
  });

  it('keeps browser tabs thin and collapsible under narrow browser panes', () => {
    expect(stylesCss).toMatch(/--browser-tab-h:\s*22px;/);
    expect(stylesCss).toMatch(
      /\.browser-surface\s*\{[^}]*grid-template-rows:\s*var\(--browser-bar-h\) var\(--browser-tab-h\) minmax\(0, 1fr\);/s
    );
    expect(stylesCss).toMatch(/\.browser-tab\s*\{[\s\S]*?min-width:\s*34px;[\s\S]*?flex:\s*1 1 118px;/);
    expect(stylesCss).toMatch(/\.browser-tab-title\s*\{[\s\S]*?min-width:\s*0;/);
  });

  it('keeps terminal tabs horizontally scrollable without vertical overflow', () => {
    expect(stylesCss).toMatch(
      /\.tab-strip\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;/
    );
  });
});
