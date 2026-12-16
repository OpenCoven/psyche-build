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

  it('reports the required checks on merge queue groups, classified by the group change', () => {
    const workflow = workflowSource();
    const changes = workflowJobSource(workflow, 'changes');

    expect(workflow).toMatch(/^on:\n  pull_request:\n(?:  #.*\n)*  merge_group:\n  push:\n/m);
    expect(changes).toContain(
      'BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}',
    );
    expect(changes).toContain(
      'HEAD_SHA: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}',
    );
    expect(changes).toContain('MERGE_GROUP_BASE_REF: ${{ github.event.merge_group.base_ref }}');
    expect(changes).toContain('fetch-depth: 0');
  });

  it('keeps macOS runners for the jobs that need macOS', () => {
    const workflow = workflowSource();
    const runner = (job: string) => workflowJobSource(workflow, job).match(/^    runs-on: (.+)$/m)?.[1];

    // The organization has few concurrent macOS runners, so a job that does
    // not depend on macOS must not hold one.
    expect(runner('quality')).toBe('macos-15');
    expect(runner('rust-test')).toBe('macos-15');
    expect(runner('ios-core')).toBe('macos-15');
    expect(runner('ios-app')).toBe('macos-15');
    expect(runner('changes')).toBe('ubuntu-24.04');
    expect(runner('desktop-web')).toBe('ubuntu-24.04');
    expect(runner('typescript-rust')).toBe('ubuntu-24.04');
    expect(runner('ios')).toBe('ubuntu-24.04');
  });

  it('cancels a superseded run in every pull request workflow that uses macOS', () => {
    for (const file of ['psyche-lifecycle.yml', 'psyche-receipt-binding.yml']) {
      const source = readFileSync(path.resolve('.github/workflows', file), 'utf8');
      expect(source, file).toContain('macos-15');
      expect(source, file).toMatch(/^on:\n  pull_request:\n/m);
      expect(source, file).not.toContain('workflow_dispatch');
      expect(source, file).toMatch(/^concurrency:\n  group: [a-z-]+-\$\{\{ github\.ref \}\}\n  cancel-in-progress: true$/m);
    }
    // A manual Contributor Acceptance run may be retained evidence, so only a
    // pull request run is ever cancelled, and a manual run has its own group.
    const acceptance = readFileSync(path.resolve('.github/workflows/contributor-acceptance.yml'), 'utf8');
    expect(acceptance).toContain('macos-15');
    expect(acceptance).toMatch(
      /^concurrency:\n  group: contributor-acceptance-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
    );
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
      'codeql.yml',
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
    const ios = workflowJobSource(workflow, 'ios');

    expect(changes).toContain('classifier');
    expect(quality).not.toContain('needs: changes');
    for (const job of [desktopWeb, rustTest, desktopCheck, iosCore, iosApp]) {
      expect(job).toContain('needs: changes');
    }
    for (const job of [desktopWeb, rustTest, desktopCheck]) {
      expect(job).toContain(
        "if: needs.changes.result == 'success' && needs.changes.outputs.desktop == 'true'",
      );
    }
    for (const job of [iosCore, iosApp]) {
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
    expect(ios).toContain('needs: [changes, ios-core, ios-app]');
    expect(ios).toContain('IOS_CORE_RESULT');
    expect(ios).toContain('IOS_APP_RESULT');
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

describe('security and supply-chain baseline contract', () => {
  it('runs CodeQL for TypeScript and Rust with least-privilege, pinned steps', () => {
    const workflow = readFileSync(codeqlWorkflowPath, 'utf8');

    expect(workflow).toContain('name: CodeQL');
    expect(workflow).toMatch(/pull_request:\s*\n\s+branches: \[main\]/);
    expect(workflow).toMatch(/push:\s*\n\s+branches: \[main\]/);
    expect(workflow).toMatch(/schedule:\s*\n\s+- cron: "[^"]+"/);
    // Workflow default is read-only; only the analyze job may upload results.
    expect(workflow).toMatch(/^permissions:\n  contents: read\n\n/m);
    expect(workflow).toMatch(
      /    permissions:\n      actions: read\n      contents: read\n      security-events: write\n/,
    );
    // Exactly the two analysis jobs (Linux languages, and weekly Swift) may
    // upload, each through the same least-privilege job block.
    const jobPermissions = /    permissions:\n      actions: read\n      contents: read\n      security-events: write\n/g;
    expect(workflow.match(/security-events: write/g) ?? []).toHaveLength(2);
    expect(workflow.match(jobPermissions) ?? []).toHaveLength(2);
    expect(workflowJobSource(workflow, 'analyze')).toMatch(jobPermissions);
    expect(workflowJobSource(workflow, 'analyze-swift')).toMatch(jobPermissions);
    expect(workflow).not.toMatch(/: write-all|contents: write|pull-requests: write/);
    // Every language with source here is scanned. The build-free ones run on
    // Linux for every pull request; Swift needs a macOS runner and a build, so
    // it runs weekly and on demand and never holds a macOS runner for a PR.
    for (const language of ['actions', 'javascript-typescript', 'python', 'ruby', 'rust']) {
      expect(workflow).toContain(`- language: ${language}\n            build-mode: none`);
    }
    expect(workflow.match(/build-mode: none/g) ?? []).toHaveLength(5);
    expect(workflowJobSource(workflow, 'analyze')).toContain('runs-on: ubuntu-24.04');
    const swift = workflowJobSource(workflow, 'analyze-swift');
    expect(swift).toContain(
      "if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
    );
    expect(swift).toContain('runs-on: macos-15');
    expect(swift).toContain('languages: swift');
    expect(swift).toContain('category: "/language:swift"');
    expect(workflow).toMatch(/^  workflow_dispatch:$/m);
    expect(workflow).toContain('cancel-in-progress: true');
    expect(workflow).toMatch(/timeout-minutes: \d+/);
    expect(workflow).toContain('persist-credentials: false');
    // Both steps come from one CodeQL release, so they share one commit.
    const codeql = [[codeqlWorkflowPath, workflow]] as const;
    expect(pinnedActionCommit(codeql, 'github/codeql-action/init')).toBe(
      pinnedActionCommit(codeql, 'github/codeql-action/analyze'),
    );
    expect(workflow).not.toContain('secrets.');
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
});
