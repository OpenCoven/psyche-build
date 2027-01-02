import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  divergentActionPins,
  pinnedActionCommit,
  rustToolchainChannel,
} from './support/dependencyPins.js';

const workflowPath = path.resolve('.github/workflows/ci.yml');
const releaseWorkflowPath = path.resolve('.github/workflows/release.yml');
const packageJsonPath = path.resolve('package.json');
const workflowsDir = path.resolve('.github/workflows');
const actionsDir = path.resolve('.github/actions');
const codeqlWorkflowPath = path.resolve('.github/workflows/codeql.yml');
const dependencyReviewWorkflowPath = path.resolve(
  '.github/workflows/dependency-review.yml',
);
const dependabotConfigPath = path.resolve('.github/dependabot.yml');
const advisoriesWorkflowPath = path.resolve('.github/workflows/advisories.yml');
const denyConfigPath = path.resolve('native/desktop/psyche-build-tauri/src-tauri/deny.toml');

// The desktop crate's direct Windows dependencies that must stay on wry's line.
const wryMatchedWindowsCrates = ['webview2-com', 'windows'];

// One `- dependency-name:` entry of a Dependabot ignore block, without comments,
// so a rule is checked only against the entry it belongs to.
function ignoreEntry(ignoreBlock: string, name: string): string {
  const entries = ignoreBlock
    .replace(/^ *#.*\n/gm, '')
    .split(/^(?= {6}- dependency-name: )/m);
  return entries.find((entry) => entry.startsWith(`      - dependency-name: ${name}\n`)) ?? '';
}

// Every workflow and local composite action, so a newly added file cannot
// escape the commit-pinning contract by not being named here.
function allWorkflowAndActionSources(): Array<[string, string]> {
  const workflows = readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => path.join(workflowsDir, name));
  const actions = readdirSync(actionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      ['action.yml', 'action.yaml']
        .map((file) => path.join(actionsDir, entry.name, file))
        .filter((file) => {
          try {
            readFileSync(file);
            return true;
          } catch {
            return false;
          }
        }),
    );
  return [...workflows, ...actions].map((file) => [file, readFileSync(file, 'utf8')]);
}

function workflowSource(): string {
  try {
    return readFileSync(workflowPath, 'utf8');
  } catch {
    return '';
  }
}

function workflowJobSource(source: string, name: string): string {
  const marker = `  ${name}:\n`;
  const start = source.indexOf(marker);
  expect(start, `${name} job`).toBeGreaterThanOrEqual(0);
  const remainder = source.slice(start + marker.length);
  const nextJob = remainder.search(/^  [a-zA-Z0-9_-]+:\n/m);
  return nextJob === -1 ? remainder : remainder.slice(0, nextJob);
}

function workflowStepSource(source: string, name: string): string {
  const marker = `      - name: ${name}\n`;
  const start = source.indexOf(marker);
  expect(start, `${name} step`).toBeGreaterThanOrEqual(0);
  const remainder = source.slice(start + marker.length);
  const nextStep = remainder.search(/^      - name: /m);
  return nextStep === -1 ? remainder : remainder.slice(0, nextStep);
}

describe('pull request CI workflow contract', () => {
  it('runs read-only checks for pull requests and pushes to main with stable job names', () => {
    const workflow = workflowSource();

    expect(workflow).toContain('name: CI');
    expect(workflow).toMatch(/pull_request:\s*\n/);
    expect(workflow).toMatch(
      /push:\s*\n\s+branches: \[main, feat\/gpu-accelerated-ade\]/,
    );
    expect(workflow).toContain('contents: read');
    expect(workflow).toContain('group: ci-${{ github.workflow }}-${{ github.ref }}');
    expect(workflow).toContain('cancel-in-progress: true');
    expect(workflow).toContain('name: TypeScript and Rust');
    expect(workflow).toContain('name: iOS');
    expect(workflow.match(/^\s{4}timeout-minutes: 60$/gm)).toHaveLength(2);
  });

  it('does not trigger CI or release workflows for the retired sync lock branch', () => {
    const workflow = workflowSource();
    const releaseWorkflow = readFileSync(releaseWorkflowPath, 'utf8');
    // The Beads synchronizer was retired under #473; its lock branch remains on
    // the remote until the M7 cleanup and must never trigger a workflow.
    const lockBranch = 'psyche-beads-project-sync-lock';

    expect(workflow).toMatch(
      /push:\s*\n\s+branches: \[main, feat\/gpu-accelerated-ade\]/,
    );
    expect(releaseWorkflow).toContain('tags: ["v*"]');
    expect(existsSync(path.resolve('.github/workflows/beads-project-sync.yml'))).toBe(false);
    for (const source of [workflow, releaseWorkflow]) {
      expect(source).not.toContain(lockBranch);
    }
  });

  it('bounds the split desktop check matrix independently', () => {
    const workflow = workflowSource();
    const job = workflowJobSource(workflow, 'desktop-check');

    expect(job).toContain('timeout-minutes: 45');
  });

  it('pins Node, pnpm, Rust, and every third-party action', () => {
    const workflow = workflowSource();
    const releaseWorkflow = readFileSync(releaseWorkflowPath, 'utf8');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      packageManager?: string;
    };
    const checkoutCount = workflow.match(/uses: actions\/checkout@/g)?.length ?? 0;

    expect(workflow).toContain('node-version: 24');
    expect(packageJson.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    for (const source of [workflow, releaseWorkflow]) {
      expect(source).not.toMatch(/pnpm\/action-setup@[^\n]+\n\s+with:\n\s+version:/);
    }
    // The pins themselves are read from the files that declare them, so an
    // update changes one place. What is asserted is that each pin exists and
    // is exact: one Rust release, and one full commit per action.
    expect(workflow).toContain(`toolchain: ${rustToolchainChannel()}`);
    for (const action of [
      'actions/checkout',
      'pnpm/action-setup',
      'actions/setup-node',
      'dtolnay/rust-toolchain',
    ]) {
      expect(pinnedActionCommit([[workflowPath, workflow]], action)).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(checkoutCount).toBeGreaterThan(0);
    expect(workflow.match(/persist-credentials: false/g) ?? []).toHaveLength(checkoutCount);

    const sources = allWorkflowAndActionSources();
    const sourceNames = sources.map(([file]) => path.basename(file));
    for (const required of [
      'ci.yml',
      'release.yml',
      'release-candidate.yml',
      'contributor-acceptance.yml',
      'dependency-review.yml',
    ]) {
      expect(sourceNames).toContain(required);
    }
    const actionUses = sources.flatMap(([file, source]) =>
      [...source.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)(\s+#.*)?$/gm)].map(
        ([, action, comment]) => ({ file: path.basename(file), action, comment }),
      ),
    );
    expect(actionUses.length).toBeGreaterThan(0);
    for (const { file, action, comment } of actionUses) {
      if (action.startsWith('./')) {
        expect(action).toBe('./.github/actions/setup-xcodegen');
      } else {
        expect(action, `${file}: ${action} must be commit-pinned`).toMatch(
          /@[0-9a-f]{40}$/,
        );
        expect(comment, `${file}: ${action} needs a trailing version comment`).toMatch(
          /#\s*\S/,
        );
      }
    }
    // One commit per action across every workflow, so an update that reaches
    // some files and not others is caught here and not at run time.
    expect(divergentActionPins(sources)).toEqual([]);
  });


  it('defines the tiered workflow topology and job contracts', () => {
    const workflow = workflowSource();

    for (const job of [
      'changes',
      'quality',
      'desktop-web',
      'rust-test',
      'desktop-check',
      'typescript-rust',
      'ios-core',
      'ios-app',
      'ios-ipad',
      'ios',
    ]) {
      expect(workflow).toContain(`  ${job}:`);
    }

    const changes = workflowJobSource(workflow, 'changes');
    const quality = workflowJobSource(workflow, 'quality');
    const desktopWeb = workflowJobSource(workflow, 'desktop-web');
    const rustTest = workflowJobSource(workflow, 'rust-test');
    const desktopCheck = workflowJobSource(workflow, 'desktop-check');
    const typescriptRust = workflowJobSource(workflow, 'typescript-rust');
    const iosCore = workflowJobSource(workflow, 'ios-core');
    const iosApp = workflowJobSource(workflow, 'ios-app');
    const iosIpad = workflowJobSource(workflow, 'ios-ipad');
    const ios = workflowJobSource(workflow, 'ios');

    expect(changes).toContain('classifier');
    expect(quality).not.toContain('needs: changes');
    for (const job of [desktopWeb, rustTest, desktopCheck, iosCore, iosApp, iosIpad]) {
      expect(job).toContain('needs: changes');
    }
    for (const job of [desktopWeb, rustTest, desktopCheck]) {
      expect(job).toContain(
        "if: needs.changes.result == 'success' && needs.changes.outputs.desktop == 'true'",
      );
    }
    for (const job of [iosCore, iosApp, iosIpad]) {
      expect(job).toContain(
        "if: needs.changes.result == 'success' && needs.changes.outputs.ios == 'true'",
      );
    }
    expect(typescriptRust).toContain(
      'needs: [changes, quality, desktop-web, rust-test, desktop-check]',
    );
    expect(typescriptRust).toContain('QUALITY_RESULT');
    expect(typescriptRust).toContain('DESKTOP_WEB_RESULT');
    expect(typescriptRust).toContain('RUST_TEST_RESULT');
    expect(typescriptRust).toContain('DESKTOP_CHECK_RESULT');
    expect(typescriptRust).toContain('success|skipped');
    // #510: a failed UI test run keeps its result bundle, for that attempt only.
    expect(iosApp).toContain('-resultBundlePath "$RUNNER_TEMP/psyche-app-tests.xcresult"');
    expect(iosApp).toMatch(
      /if: failure\(\) && needs\.changes\.outputs\.ios == 'true'\n\s+uses: actions\/upload-artifact@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+name: ios-app-test-results-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/psyche-app-tests\.xcresult/,
    );
    expect(iosApp).toContain('retention-days: 7');
    expect(ios).toContain('needs: [changes, ios-core, ios-app, ios-ipad]');
    expect(ios).toContain('IOS_IPAD_RESULT: ${{ needs.ios-ipad.result }}');
    expect(ios).toContain(
      'for result in "$IOS_CORE_RESULT" "$IOS_APP_RESULT" "$IOS_IPAD_RESULT"; do',
    );
    expect(ios).toContain('success|skipped');
    expect(ios).toContain('runs-on: ubuntu-24.04');
    expect(workflow).not.toContain('  desktop-runtime:');
    expect(desktopWeb.match(/build:web/g) ?? []).toHaveLength(1);
    expect(rustTest.match(/cargo fmt/g) ?? []).toHaveLength(1);
    expect(rustTest).toContain('cargo test');
    expect(desktopCheck).toContain('cargo check');
    expect(desktopCheck).not.toContain('pnpm vitest');
    expect(desktopCheck).not.toContain('build:web');
    expect(desktopCheck).toContain('shell: bash');
    expect(workflow).toContain('smoke:pack');
    expect(workflow).toContain('PsycheApp');
    expect(workflow).toContain('cargo test');
    expect(workflow).toContain('if: always()');
    expect(workflow).toContain('CHANGES_RESULT');
    expect(workflow).toContain('Acquire::Retries=3');
    expect(workflow).toContain('DEBIAN_FRONTEND=noninteractive');
    expect(workflow).toContain('timeout-minutes: 10');
  });

  it('runs the complete non-secret TypeScript, package, Rust, and frontend gates', () => {
    const workflow = workflowSource();
    const typescriptJob = workflowJobSource(workflow, 'typescript-rust');

    expect(workflow).toContain('runs-on: macos-15');
    expect(workflow).toContain('- name: Install tmux');
    expect(workflow).toContain('brew install tmux');
    expect(workflow.indexOf('brew install tmux')).toBeLessThan(workflow.indexOf('pnpm test'));
    // `tee` would otherwise report success for a failing harness, so the
    // pipeline must run under pipefail and the evidence must be retained.
    expect(workflow).toMatch(
      /set -euo pipefail\n\s+pnpm --silent recovery:harness \| tee/,
    );
    expect(workflow).toContain('name: recovery-harness-${{ github.run_id }}-${{ github.run_attempt }}');
    // Retention must survive a failing harness, and a missing report must fail
    // the job rather than warn; otherwise a green run can carry no evidence.
    const qualityJob = workflowJobSource(workflow, 'quality');
    expect(qualityJob).toMatch(
      /- name: Upload recovery harness evidence\n\s+if: always\(\)/,
    );
    expect(qualityJob).toMatch(
      /path: \$\{\{ runner\.temp \}\}\/recovery-harness\.json[\s\S]{0,400}if-no-files-found: error/,
    );
    expect(qualityJob).not.toMatch(/if-no-files-found: (?:warn|ignore)/);
    // Release-metadata drift must fail every change, before tests, while the
    // tag-bound release:check in release.yml stays the authoritative gate.
    expect(qualityJob).toContain('- name: Require coherent release versions');
    expect(qualityJob).toContain('run: pnpm release:coherence');
    expect(qualityJob.indexOf('pnpm release:coherence')).toBeLessThan(
      qualityJob.indexOf('pnpm test'),
    );
    expect(qualityJob).not.toMatch(/release:coherence[\s\S]{0,80}continue-on-error/);
    // A project-config schema bump past the rollback floor must fail every
    // change, before tests, so a rollback to the floor stays safe (#477).
    expect(qualityJob).toMatch(
      /- name: Require the project-config schema to match the rollback floor\n\s+run: pnpm release:rollback-floor\n/,
    );
    expect(qualityJob.indexOf('pnpm release:rollback-floor')).toBeGreaterThan(
      qualityJob.indexOf('pnpm release:coherence'),
    );
    expect(qualityJob.indexOf('pnpm release:rollback-floor')).toBeLessThan(
      qualityJob.indexOf('pnpm test'),
    );
    expect(qualityJob).not.toMatch(/release:rollback-floor[\s\S]{0,80}continue-on-error/);
    expect(qualityJob).not.toMatch(
      /Require the project-config schema to match the rollback floor\n\s+if:/,
    );
    expect(workflow).toContain('pnpm install --frozen-lockfile');
    for (const command of [
      'pnpm docs:focus:check',
      'pnpm --dir docs build',
      'pnpm test',
      'pnpm --silent recovery:harness',
      'pnpm typecheck',
      'pnpm build',
      'pnpm smoke:pack',
      'cargo fmt --manifest-path "$MANIFEST" --check',
      'cargo test --manifest-path "$MANIFEST" --locked',
      'cargo check --manifest-path "$MANIFEST" --locked',
      'pnpm --dir native/desktop/psyche-build-tauri build:web',
    ]) {
      expect(workflow).toContain(command);
    }
    expect(typescriptJob.match(/pnpm --dir docs build/g)).toHaveLength(1);
    expect(typescriptJob.indexOf('pnpm docs:focus:check')).toBeLessThan(
      typescriptJob.indexOf('pnpm --dir docs build'),
    );
    expect(typescriptJob.indexOf('pnpm --dir docs build')).toBeLessThan(
      typescriptJob.indexOf('pnpm build'),
    );
    expect(workflow).not.toContain('secrets.');
  });

  it('pins the Apple toolchain and runs deterministic iOS build and test gates', () => {
    const workflow = workflowSource();
    const destination = 'platform=iOS Simulator,OS=26.2,name=iPhone 16 Pro';

    expect(workflow).toContain('DEVELOPER_DIR: /Applications/Xcode_26.2.app/Contents/Developer');
    expect(workflow).toContain("grep -Fx 'Xcode 26.2'");
    expect(workflow).toContain("grep -Fx 'Build version 17C52'");
    expect(workflow).toContain('uses: ./.github/actions/setup-xcodegen');
    expect(workflow).not.toContain('XCODEGEN_VERSION=');
    expect(workflow).not.toContain('XCODEGEN_SHA256=');
    expect(workflow).toContain('xcrun simctl list devices available');
    expect(workflow).toContain('iPhone 16 Pro');
    expect(workflow).toContain('com.apple.CoreSimulator.SimRuntime.iOS-26-2');
    expect(workflow).toContain('pnpm ios:project:check');
    expect(workflow).toContain('-scheme PsycheCore');
    expect(workflow).toContain('-scheme PsycheApp');
    expect(workflow.match(new RegExp(destination.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')))
      .toHaveLength(3);
    expect(workflow).toContain('test');
    expect(workflow).toContain('build');
  });
});

describe('iOS test time limits (#510)', () => {
  const workflow = readFileSync(workflowPath, 'utf8');

  // The slowest passing test between 2026-11-16 and 2027-01-02 took 93 seconds
  // in iOS Core and 280 seconds in iOS app, runner stalls included.
  it.each([
    ['ios-core', 300],
    ['ios-app', 600],
    ['ios-ipad', 600],
  ])('fails a stuck %s test after %i seconds', (job, allowance) => {
    const source = workflowJobSource(workflow, job);
    const testCommands = (source.match(/xcodebuild test \\\n(?:.*\\\n)*.*/g) ?? [])
      .map((command) => `${command.replace(/\s+\\?\s*/g, ' ')} `);

    expect(testCommands).toHaveLength(1);
    // Any other form of test command would run without the limit.
    expect(source.match(/xcodebuild\b.*\btest/g)).toHaveLength(1);
    expect(testCommands[0]).toContain('-test-timeouts-enabled YES');
    expect(testCommands[0]).toContain(`-default-test-execution-time-allowance ${allowance} `);
    expect(testCommands[0]).toContain(`-maximum-test-execution-time-allowance ${allowance} `);
    // A retry would hide the stuck test that the limit is there to show.
    expect(testCommands[0]).not.toContain('-retry-tests-on-failure');
  });
});

describe('required iOS jobs', () => {
  // GitHub reports a job that may fail as a success, so the iOS check would pass.
  it.each(['ios-core', 'ios-app', 'ios-ipad', 'ios'])('does not let %s fail quietly', (job) => {
    expect(workflowJobSource(readFileSync(workflowPath, 'utf8'), job)).not.toContain('continue-on-error');
  });
});

describe('iPad-only UI tests (#510)', () => {
  const ipadJob = () => workflowJobSource(readFileSync(workflowPath, 'utf8'), 'ios-ipad');
  const uiTestsDir = path.resolve('native/ios/PsycheApp/Tests/PsycheAppUITests');
  const uiTestSources = readdirSync(uiTestsDir)
    .filter((name) => name.endsWith('.swift'))
    .map((name) => readFileSync(path.join(uiTestsDir, name), 'utf8'));

  it('runs exactly the UI tests that skip themselves on an iPhone', () => {
    const job = ipadJob();
    const ipadOnly = uiTestSources.flatMap((source) => {
      const suite = /class (\w+): XCTestCase/.exec(source)?.[1];
      return source
        .split(/^(?= {4}\S.*\bfunc | {4}func )/m)
        .filter((method) => /^.*\bfunc test\w+\(/.test(method) && method.includes('requireRegularWidth('))
        .map((method) => `PsycheAppUITests/${suite}/${/func (test\w+)\(/.exec(method)?.[1]}`);
    });
    const selected = [...job.matchAll(/^ +-only-testing:(\S+)$/gm)].map(([, name]) => name);

    expect(ipadOnly.length).toBeGreaterThan(0);
    expect(selected.sort()).toEqual(ipadOnly.sort());
    // One declaration and one call per test: a call from a helper would hide
    // the tests behind it from the list above.
    expect(uiTestSources.join('\n').match(/requireRegularWidth\(/g)).toHaveLength(ipadOnly.length + 1);
    // The width guards are the only reasons a UI test skips. Another kind of
    // skip would need its own place to run.
    expect(uiTestSources.join('\n').match(/XCTSkip/g)).toHaveLength(2);
  });

  it('runs them on the pinned iPad and fails when one is skipped or missing', () => {
    const job = ipadJob();
    expect(job.match(/-destination .*/g)).toEqual([
      "-destination 'platform=iOS Simulator,OS=26.2,name=iPad Pro 13-inch (M5)' \\",
    ]);
    expect(job).toContain('any(.name == "iPad Pro 13-inch (M5)" and .isAvailable == true)');
    // xcodebuild reports success for a run in which every test was skipped.
    expect(job).toContain('xcrun xcresulttool get test-results summary');
    expect(job).toContain('--argjson expected "${#ipad_tests[@]}"');
    expect(job).toContain("'.passedTests == $expected and .skippedTests == 0'");
    expect(job).toMatch(/::error::Not every iPad-only UI test ran and passed"\n.*\n +exit 1\n +fi\n/);
    expect(workflowStepSource(job, 'Run the iPad-only UI tests')).not.toMatch(/^ +if: /m);
  });

  it('keeps the result bundle of a failed run, for that attempt only', () => {
    const job = ipadJob();
    expect(job).toContain('-resultBundlePath "$RUNNER_TEMP/psyche-ipad-tests.xcresult"');
    expect(job).toMatch(
      /if: failure\(\)\n\s+uses: actions\/upload-artifact@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+name: ios-ipad-test-results-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/psyche-ipad-tests\.xcresult/,
    );
    expect(job).toContain('retention-days: 7');
  });
});

describe('security and supply-chain baseline contract', () => {
  it('relies on GitHub CodeQL default setup without a duplicate disabled workflow file', () => {
    // Under #478 the owner designated GitHub CodeQL default setup as the
    // official scanner; keeping a second disabled codeql.yml file caused drift.
    expect(existsSync(codeqlWorkflowPath)).toBe(false);
  });

  it('fails pull requests that introduce high-severity vulnerable dependencies', () => {
    const workflow = readFileSync(dependencyReviewWorkflowPath, 'utf8');

    expect(workflow).toMatch(/^on:\n  pull_request:\n/m);
    expect(workflow).toMatch(/^permissions:\n  contents: read\n\n/m);
    expect(workflow).not.toContain('pull-requests: write');
    expect(workflow).not.toMatch(/: write/);
    expect(
      pinnedActionCommit(
        [[dependencyReviewWorkflowPath, workflow]],
        'actions/dependency-review-action',
      ),
    ).toMatch(/^[0-9a-f]{40}$/);
    expect(workflow).toContain('fail-on-severity: high');
    expect(workflow).toContain('comment-summary-in-pr: never');
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).toMatch(/timeout-minutes: \d+/);
    expect(workflow).not.toContain('secrets.');
  });

  it('checks locked dependencies against published advisories every week, read-only', () => {
    const workflow = readFileSync(advisoriesWorkflowPath, 'utf8');

    // Weekly, on demand, and when a lockfile or the configuration changes. A
    // pull request runs with the read-only token, never in the base's context.
    expect(workflow).toMatch(/^  schedule:\n(?:    #[^\n]*\n)*    - cron: '\d+ \d+ \* \* 1'\n/m);
    expect(workflow).toMatch(/^  workflow_dispatch:\n/m);
    expect(workflow).toMatch(/^  pull_request:\n    paths:\n/m);
    expect(workflow).not.toContain('pull_request_target');
    for (const lockfile of [
      'pnpm-lock.yaml',
      'docs/pnpm-lock.yaml',
      'native/desktop/psyche-build-tauri/src-tauri/Cargo.lock',
      'native/desktop/psyche-build-tauri/src-tauri/deny.toml',
    ]) {
      expect(workflow).toContain(`      - '${lockfile}'\n`);
    }
    expect(workflow).toMatch(/^permissions:\n  contents: read\n\n/m);
    expect(workflow).not.toMatch(/: write/);
    expect(workflow).not.toContain('secrets.');
    const checkouts = workflow.match(/uses: actions\/checkout@/g) ?? [];
    expect(checkouts).toHaveLength(2);
    expect(workflow.match(/persist-credentials: false/g) ?? []).toHaveLength(checkouts.length);
    expect(workflow.match(/timeout-minutes: \d+/g) ?? []).toHaveLength(2);

    // Rust: one exact cargo-deny release from its own lockfile, on the pinned
    // toolchain, checking advisories only, without updating Cargo.lock.
    expect(workflow).toContain(`toolchain: ${rustToolchainChannel()}`);
    expect(workflow).toMatch(/cargo install --locked cargo-deny --version \d+\.\d+\.\d+\n/);
    expect(workflow).toContain(
      'cargo deny --manifest-path native/desktop/psyche-build-tauri/src-tauri/Cargo.toml --locked check advisories',
    );
    // npm: both lockfiles, failing on high and critical, each in its own step
    // so a failure in one still reports the other.
    expect(workflow).toContain('        run: pnpm audit --audit-level high\n');
    expect(workflow).toMatch(
      /^        if: \$\{\{ !cancelled\(\) \}\}\n        run: pnpm --dir docs audit --audit-level high\n/m,
    );

    const deny = readFileSync(denyConfigPath, 'utf8');
    expect(deny).not.toMatch(/^\s*db-path\s*=/m);
    // Every advisory fails the check wherever the crate sits in the graph, and
    // so does an ignore that no longer matches anything.
    const [settings, ...entries] = deny.split(/^\[\[advisories\.ignore\]\]\n/m);
    expect(settings).toMatch(
      /^\[advisories\]\nversion = 2\nyanked = "deny"\nunmaintained = "all"\nunsound = "all"\nunused-ignored-advisory = "deny"\n/m,
    );
    expect(settings).not.toMatch(/^ignore\s*=/m);
    // Each ignore is its own table: an advisory carries a reason, the crates
    // allowed to bring it in, and an expiry; a yanked crate carries a reason.
    const ignores = entries.map((entry) => {
      const fields = new Map<string, unknown>();
      for (const line of entry.split('\n')) {
        if (line === '' || line.startsWith('#')) continue;
        const field = /^([a-z]+) = (.+)$/.exec(line);
        expect(field, `unexpected line in an ignore: ${line}`).not.toBeNull();
        fields.set(field![1], JSON.parse(field![2]));
      }
      return fields;
    });
    expect(ignores.length).toBeGreaterThan(0);
    const ignoredIds: string[] = [];
    for (const fields of ignores) {
      const id = fields.get('id');
      const reason = fields.get('reason');
      expect(typeof reason === 'string' && reason.length > 40, `${String(id ?? fields.get('crate'))} needs a reason`).toBe(true);
      if (id === undefined) {
        expect([...fields.keys()].sort()).toEqual(['crate', 'reason']);
        expect(fields.get('crate')).toMatch(/^[a-z0-9_-]+@\d+\.\d+\.\d+$/);
        continue;
      }
      expect([...fields.keys()].sort()).toEqual(['allow', 'expiry', 'id', 'reason']);
      expect(id).toMatch(/^RUSTSEC-\d{4}-\d{4}$/);
      ignoredIds.push(id as string);
      const allow = fields.get('allow');
      expect(Array.isArray(allow) && allow.length > 0, `${id} needs an allow list`).toBe(true);
      expect(fields.get('expiry'), `${id} needs an expiry date`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    // Every advisory the file names is one it ignores, once.
    const namedIds = [...deny.matchAll(/RUSTSEC-\d{4}-\d{4}/g)].map(([id]) => id);
    expect(ignoredIds.sort()).toEqual([...new Set(namedIds)].sort());
  });

  it('schedules grouped weekly Dependabot updates for every lockfile-owning ecosystem', () => {
    const config = readFileSync(dependabotConfigPath, 'utf8');
    const entries = config.split(/^  - package-ecosystem: /m).slice(1);
    const byTarget = new Map(
      entries.map((entry) => {
        const ecosystem = entry.slice(0, entry.indexOf('\n')).trim();
        const directory = /^\s+directory: (\S+)$/m.exec(entry)?.[1];
        return [`${ecosystem} ${directory}`, entry];
      }),
    );

    expect(config).toMatch(/^version: 2$/m);
    // The nested docs lockfile serves the standalone Vercel deployment, so it
    // is a second npm target rather than part of the root workspace entry.
    expect([...byTarget.keys()].sort()).toEqual([
      'cargo /native/desktop/psyche-build-tauri/src-tauri',
      'github-actions /',
      'npm /',
      'npm /docs',
    ]);
    const groups = [...config.matchAll(/^      ([a-z0-9-]+):\n\s+update-types:/gm)].map(([, name]) => name);
    expect(new Set(groups).size).toBe(groups.length);
    for (const entry of byTarget.values()) {
      expect(entry).toContain('interval: weekly');
      expect(entry).toMatch(/open-pull-requests-limit: [1-9]\b/);
      expect(entry).toContain('update-types: [minor, patch]');
      // Must outlast pnpm's minimumReleaseAge so frozen installs still pass.
      expect(entry).toMatch(/default-days: [2-9]\b/);
    }
    // No label is created by this file; reference none that may not exist.
    expect(config).not.toMatch(/^\s+labels:/m);
  });

  it('leaves the held Tauri dev-dependency pins to move by hand with tauri', () => {
    // The desktop manifest holds some Tauri crates on an exact (=) or tilde (~)
    // line that compiles with the locked tauri. A grouped Dependabot bump that
    // moves one of them alone fails to compile (#684, #698, #703), so Dependabot
    // must ignore every held pin. Each one moves in the same change as tauri.
    // Any section counts, in either string or table form; a vendored path crate
    // is not fetched from crates.io, so it is not a pin Dependabot can move.
    const manifest = readFileSync(
      path.resolve('native/desktop/psyche-build-tauri/src-tauri/Cargo.toml'),
      'utf8',
    );
    const heldPins = [
      ...manifest.matchAll(/^([A-Za-z0-9_-]+) *= *(?:"[=~]|\{(?![^}\n]*\bpath *=)[^}\n]*\bversion *= *"[=~])/gm),
    ].map(([, name]) => name);
    expect(heldPins.sort()).toEqual(['tauri-codegen', 'tauri-macros', 'tauri-runtime']);

    const config = readFileSync(dependabotConfigPath, 'utf8');
    const cargoEntry =
      config
        .split(/^  - package-ecosystem: /m)
        .find((entry) => entry.startsWith('cargo\n')) ?? '';
    const ignoreBlock = /^    ignore:\n((?: {6}.*\n| *#.*\n)+)/m.exec(cargoEntry)?.[1] ?? '';
    const ignored = [...ignoreBlock.matchAll(/^ {6}- dependency-name: (\S+)$/gm)].map(([, name]) => name);
    expect(ignored.sort()).toEqual([...heldPins, ...wryMatchedWindowsCrates].sort());
    // Ignore the whole crate, not a version range, so no bump of a held pin
    // can arrive on its own.
    for (const name of heldPins) {
      expect(ignoreEntry(ignoreBlock, name)).not.toMatch(/versions:|update-types:/);
    }
  });

  it('keeps the Windows crates that must match wry on their line', () => {
    // The app's direct webview2-com and windows dependencies have to be on the
    // same line as the ones wry uses, or the Windows build fails on mismatched
    // types. Dependabot moved them alone in #487 and #653. A patch release on
    // the line is safe, so only an update that leaves the line is ignored.
    const manifest = readFileSync(
      path.resolve('native/desktop/psyche-build-tauri/src-tauri/Cargo.toml'),
      'utf8',
    );
    const windowsDependencies =
      /^\[target\.'cfg\(target_os = "windows"\)'\.dependencies\]\n((?:(?!\[).*\n)*)/m.exec(manifest)?.[1] ?? '';
    const config = readFileSync(dependabotConfigPath, 'utf8');
    const cargoEntry =
      config
        .split(/^  - package-ecosystem: /m)
        .find((entry) => entry.startsWith('cargo\n')) ?? '';
    const ignoreBlock = /^    ignore:\n((?: {6}.*\n| *#.*\n)+)/m.exec(cargoEntry)?.[1] ?? '';

    for (const name of wryMatchedWindowsCrates) {
      expect(windowsDependencies).toMatch(new RegExp(`^${name} *=`, 'm'));
      const entry = ignoreEntry(ignoreBlock, name);
      expect(entry).toMatch(
        /^ {8}update-types: \["version-update:semver-major", "version-update:semver-minor"\]$/m,
      );
      expect(entry).not.toMatch(/semver-patch|versions:/);
      // A repeated key would leave only the last one in force.
      expect(entry.match(/update-types:/g)).toHaveLength(1);
    }
  });
});
