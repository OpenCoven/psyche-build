import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';

const classifier = resolve('scripts/classify-ci-changes.sh');
const workspaces: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createRepository(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'psyche-ci-classifier-'));
  workspaces.push(cwd);
  git(cwd, 'init', '--quiet');
  git(cwd, 'config', 'user.name', 'CI Test');
  git(cwd, 'config', 'user.email', 'ci@example.test');
  writeFileSync(join(cwd, 'README.md'), 'baseline\n');
  git(cwd, 'add', 'README.md');
  git(cwd, 'commit', '--quiet', '-m', 'baseline');
  return cwd;
}

function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '--all');
  git(cwd, 'commit', '--quiet', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function classify(
  cwd: string,
  baseSha: string,
  headSha: string,
  eventName: 'pull_request' | 'push' | 'merge_group',
  extraEnv: Record<string, string> = {},
): Record<string, string> {
  const output = join(cwd, 'github-output.txt');
  execFileSync('bash', [classifier], {
    cwd,
    env: {
      ...process.env,
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_OUTPUT: output,
      ...extraEnv,
    },
  });
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('=')),
  );
}

afterEach(() => {
  for (const workspace of workspaces.splice(0)) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

describe('CI change classifier', () => {
  it('classifies both sides of a native-file rename', () => {
    const cwd = createRepository();
    mkdirSync(join(cwd, 'native/ios'), { recursive: true });
    writeFileSync(join(cwd, 'native/ios/Feature.swift'), 'struct Feature {}\n');
    const base = commitAll(cwd, 'add iOS source');
    mkdirSync(join(cwd, 'docs'), { recursive: true });
    renameSync(
      join(cwd, 'native/ios/Feature.swift'),
      join(cwd, 'docs/Feature.swift'),
    );
    const head = commitAll(cwd, 'move iOS source');

    expect(classify(cwd, base, head, 'pull_request')).toMatchObject({
      ios: 'true',
      typescript: 'true',
    });
  });

  it('fails open for an initial multi-commit push', () => {
    const cwd = createRepository();
    mkdirSync(join(cwd, 'native/ios'), { recursive: true });
    writeFileSync(join(cwd, 'native/ios/Feature.swift'), 'struct Feature {}\n');
    commitAll(cwd, 'add iOS source');
    mkdirSync(join(cwd, 'docs'), { recursive: true });
    writeFileSync(join(cwd, 'docs/update.md'), 'docs\n');
    const head = commitAll(cwd, 'add docs');

    expect(classify(cwd, '0'.repeat(40), head, 'push')).toEqual({
      desktop: 'true',
      ios: 'true',
      typescript: 'true',
    });
  });

  it('runs iOS and TypeScript validation for shared protocol fixtures', () => {
    const cwd = createRepository();
    const base = git(cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(cwd, 'protocol-fixtures'), { recursive: true });
    writeFileSync(join(cwd, 'protocol-fixtures/mobile-control.json'), '{}\n');
    const head = commitAll(cwd, 'change protocol fixture');

    expect(classify(cwd, base, head, 'pull_request')).toMatchObject({
      ios: 'true',
      typescript: 'true',
    });
  });

  it('runs desktop and TypeScript validation for Tauri tests', () => {
    const cwd = createRepository();
    const base = git(cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(cwd, '__tests__'), { recursive: true });
    writeFileSync(join(cwd, '__tests__/tauriExample.test.ts'), 'export {};\n');
    const head = commitAll(cwd, 'change Tauri test');

    expect(classify(cwd, base, head, 'pull_request')).toMatchObject({
      desktop: 'true',
      typescript: 'true',
    });
  });

  it('runs only the TypeScript and docs surface for root-level prose', () => {
    const cwd = createRepository();
    const base = git(cwd, 'rev-parse', 'HEAD');
    writeFileSync(join(cwd, 'CHANGELOG.md'), '# Changelog\n');
    writeFileSync(join(cwd, 'README.md'), 'changed\n');
    writeFileSync(join(cwd, 'LICENSE'), 'license\n');
    const head = commitAll(cwd, 'change root prose');

    expect(classify(cwd, base, head, 'pull_request')).toEqual({
      desktop: 'false',
      ios: 'false',
      typescript: 'true',
    });
  });

  it('keeps every surface for prose that is not at the root, or a root file that is not prose', () => {
    const cwd = createRepository();
    const base = git(cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(cwd, 'release'), { recursive: true });
    writeFileSync(join(cwd, 'release/NOTES.md'), 'notes\n');
    const nested = commitAll(cwd, 'change nested prose');
    writeFileSync(join(cwd, 'tsconfig.json'), '{}\n');
    const rootConfig = commitAll(cwd, 'change root config');

    for (const [from, to] of [[base, nested], [nested, rootConfig]]) {
      expect(classify(cwd, from, to, 'pull_request')).toEqual({
        desktop: 'true',
        ios: 'true',
        typescript: 'true',
      });
    }
  });

  it('classifies a merge group against the target branch, covering the groups queued ahead of it', () => {
    const cwd = createRepository();
    git(cwd, 'branch', '--move', 'main');
    git(cwd, 'remote', 'add', 'origin', cwd);
    git(cwd, 'checkout', '--quiet', '--detach');
    // The first queued pull request changes iOS; the second only README.
    // GitHub may report the second group's base as the first group's head.
    mkdirSync(join(cwd, 'native/ios'), { recursive: true });
    writeFileSync(join(cwd, 'native/ios/Feature.swift'), 'struct Feature {}\n');
    const firstGroup = commitAll(cwd, 'queued iOS change');
    writeFileSync(join(cwd, 'README.md'), 'queued docs change\n');
    const secondGroup = commitAll(cwd, 'queued docs change');

    expect(
      classify(cwd, firstGroup, secondGroup, 'merge_group', {
        MERGE_GROUP_BASE_REF: 'refs/heads/main',
      }),
    ).toEqual({
      desktop: 'false',
      ios: 'true',
      typescript: 'true',
    });
  });

  it('fails open for a merge group whose target branch cannot be resolved', () => {
    const cwd = createRepository();
    git(cwd, 'remote', 'add', 'origin', cwd);
    const base = git(cwd, 'rev-parse', 'HEAD');
    writeFileSync(join(cwd, 'README.md'), 'queued docs change\n');
    const head = commitAll(cwd, 'queued docs change');

    for (const ref of ['', 'refs/heads/missing', 'main; echo injected']) {
      expect(classify(cwd, base, head, 'merge_group', { MERGE_GROUP_BASE_REF: ref })).toEqual({
        desktop: 'true',
        ios: 'true',
        typescript: 'true',
      });
    }
  });

  it('fails open when the classifier itself changes', () => {
    const cwd = createRepository();
    const base = git(cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(cwd, 'scripts'), { recursive: true });
    writeFileSync(join(cwd, 'scripts/classify-ci-changes.sh'), '#!/bin/sh\n');
    const head = commitAll(cwd, 'change classifier');

    expect(classify(cwd, base, head, 'pull_request')).toEqual({
      desktop: 'true',
      ios: 'true',
      typescript: 'true',
    });
  });
});
