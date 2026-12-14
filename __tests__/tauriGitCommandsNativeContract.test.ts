import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { readDesktopCommandSurface } from './support/desktopCompositionRoot.js';

const gitControl = readFileSync(
  'native/desktop/psyche-build-tauri/src-tauri/src/git_control.rs',
  'utf8',
);
const lib = readFileSync('native/desktop/psyche-build-tauri/src-tauri/src/lib.rs', 'utf8');
const COMMANDS = ['git_worktrees', 'git_status', 'git_diff', 'git_log'];

describe('Tauri Git commands native contract', () => {
  // A synchronous command runs on the main thread and freezes the window while
  // it works; git_worktrees once held it for minutes on a large repository.
  test('registers every Git command as an async command that runs on a worker thread', () => {
    const surface = readDesktopCommandSurface();
    const module = gitControl.slice(
      gitControl.indexOf('pub(crate) mod commands {'),
      gitControl.indexOf('\n}\n', gitControl.indexOf('pub(crate) mod commands {')),
    );
    expect(module).toMatch(/tauri::async_runtime::spawn_blocking\(work\)\s*\.await/);
    expect(lib).toContain(
      'use git_control::commands::{git_diff, git_log, git_status, git_worktrees};',
    );
    for (const name of COMMANDS) {
      expect(surface).toMatch(new RegExp(`\\n\\s*${name},`));
      expect(module).toMatch(
        new RegExp(
          `#\\[tauri::command\\]\\s*pub\\(crate\\) async fn ${name}\\([\\s\\S]*?off_main_thread\\(move \\|\\| super::${name}\\(`,
        ),
      );
      // The blocking body is not itself a command, so it cannot be registered by mistake.
      expect(gitControl).not.toMatch(
        new RegExp(`#\\[tauri::command\\]\\s*pub\\(crate\\) fn ${name}\\(`),
      );
    }
  });

  // Restore asks for the list without dirty flags (#649); that path must not
  // fall back onto the main thread either.
  test('runs the list-only form of git_worktrees on a worker thread too', () => {
    const module = gitControl.slice(
      gitControl.indexOf('pub(crate) mod commands {'),
      gitControl.indexOf('\n}\n', gitControl.indexOf('pub(crate) mod commands {')),
    );
    expect(module).toMatch(
      /async fn git_worktrees\(\s*root: String,\s*status: Option<bool>,?\s*\)[\s\S]*?if status == Some\(false\) \{\s*off_main_thread\(move \|\| super::git_worktree_list\(root\)\)\.await/,
    );
    expect(gitControl).toMatch(/\npub\(crate\) fn git_worktree_list\(root: String\)/);
    expect(gitControl).not.toMatch(/#\[tauri::command\]\s*pub\(crate\) (async )?fn git_worktree_list\(/);
  });
});
