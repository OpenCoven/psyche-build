import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { readDesktopCommandSurface } from './support/desktopCompositionRoot.js';

const repoRoot = process.cwd();
const tauriRoot = join(repoRoot, 'native', 'desktop', 'psyche-build-tauri', 'src-tauri');
const cargoToml = readFileSync(join(tauriRoot, 'Cargo.toml'), 'utf8');
// Follows the composition root wherever it lives. The ordering asserted below
// is the contract; which file holds `run()` is not.
const tauriLib = readDesktopCommandSurface();
const tauriConfig = JSON.parse(readFileSync(join(tauriRoot, 'tauri.conf.json'), 'utf8')) as {
  plugins?: Record<string, { enabled?: boolean }>;
};

describe('macOS WKWebView frame pacing', () => {
  it('unlocks the native display refresh rate for every Tauri webview', () => {
    // tauri-plugin-macos-fps needs Rust 1.85. tauri itself may ask for more.
    const [, major, minor] = /^rust-version = "(\d+)\.(\d+)"$/m.exec(cargoToml) ?? [];
    expect(Number(major) * 1000 + Number(minor)).toBeGreaterThanOrEqual(1 * 1000 + 85);
    expect(cargoToml).toMatch(
      /\[target\.'cfg\(target_os = "macos"\)'\.dependencies\][\s\S]*^tauri-plugin-macos-fps = "0\.1\.0"$/m,
    );
    expect(tauriConfig.plugins?.['macos-fps']).toMatchObject({ enabled: true });
    expect(tauriLib).toContain('.plugin(tauri_plugin_macos_fps::init())');
    expect(tauriLib).toContain('#[cfg(target_os = "macos")]');
  });

  it('registers high-refresh support before the app starts creating webviews', () => {
    const fpsPlugin = tauriLib.indexOf('.plugin(tauri_plugin_macos_fps::init())');
    const setup = tauriLib.indexOf('.setup(move |app|');
    const run = tauriLib.indexOf('.run(context)');

    expect(fpsPlugin).toBeGreaterThan(-1);
    expect(setup).toBeGreaterThan(fpsPlugin);
    expect(run).toBeGreaterThan(setup);
  });
});
