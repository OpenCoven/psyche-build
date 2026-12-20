import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCommandsFor,
  channelConfig,
  createDevTauriConfig,
  parseBuildArguments,
  readBundleIdentity,
  resolveCommit,
  runCommand,
  sourceIsDirty,
  writeDevTauriConfig,
} from '../../scripts/build-macos-app.mjs';
import type { CommandResult } from '../../scripts/build-macos-app.mjs';
import {
  repositoryRoot,
  tauriRelativeCwd,
  manifestPath,
  devConfigPath,
  packageJson,
  baseTauriConfig,
  macosTauriOverlay,
  createScratchDirectory,
  waitForPaths,
  readPositivePid,
  assertSignalablePid,
  processIsAlive,
  waitForProcessToStop,
  runGit,
} from './fixtures.js';

describe('macOS build channels', () => {
  it('defines stable and dev app build scripts and preserves production identity', () => {
    expect(packageJson.scripts['app:stable']).toBe('node scripts/build-macos-app.mjs stable');
    expect(packageJson.scripts['app:dev']).toBe('node scripts/build-macos-app.mjs dev');
    expect(baseTauriConfig.productName).toBe('Psyche Build');
    expect(baseTauriConfig.identifier).toBe('dev.opencoven.psyche');
    expect(baseTauriConfig.app.windows[0].title).toBe('Psyche Build');
  });

  it('documents stable and dev local app workflows and their isolation boundary', () => {
    const contributing = readFileSync(join(repositoryRoot, 'CONTRIBUTING.md'), 'utf8');

    expect(contributing).toContain('pnpm app:stable -- <git-ref>');
    expect(contributing).toContain('pnpm app:dev');
    expect(contributing).toContain('~/Applications/Psyche Build.app');
    expect(contributing).toContain('~/Applications/Psyche Build Dev.app');
    expect(contributing).toContain('temporary detached worktree');
    expect(contributing).toMatch(
      /preferences, WebView data, caches, and\s+restored state isolated/,
    );
    expect(contributing).toContain(
      'Local commands do not create a signed or notarized public release.',
    );
  });

  describe('parseBuildArguments', () => {
    it('parses stable builds with exactly one nonblank git ref after removing separators', () => {
      expect(parseBuildArguments(['stable', '--', 'origin/release/v1.2.3'])).toEqual({
        channel: 'stable',
        ref: 'origin/release/v1.2.3',
      });
      expect(parseBuildArguments(['stable', '  origin/release/v1.2.3  '])).toEqual({
        channel: 'stable',
        ref: 'origin/release/v1.2.3',
      });
    });

    it('parses dev builds with no ref after removing separators', () => {
      expect(parseBuildArguments(['--', 'dev', '--'])).toEqual({ channel: 'dev' });
    });

    it('rejects channels other than stable or dev', () => {
      expect(() => parseBuildArguments(['preview'])).toThrow(
        'Build channel must be "stable" or "dev"',
      );
    });

    it('rejects stable builds without exactly one nonblank git ref', () => {
      expect(() => parseBuildArguments(['stable'])).toThrow(
        'stable builds require exactly one nonblank Git ref',
      );
      expect(() => parseBuildArguments(['stable', '   '])).toThrow(
        'stable builds require exactly one nonblank Git ref',
      );
      expect(() => parseBuildArguments(['stable', 'main', 'release'])).toThrow(
        'stable builds require exactly one nonblank Git ref',
      );
    });

    it('rejects dev builds when a git ref is provided', () => {
      expect(() => parseBuildArguments(['dev', 'main'])).toThrow(
        'dev builds do not accept a Git ref',
      );
    });
  });

  describe('channelConfig', () => {
    it('returns stable channel identity', () => {
      expect(channelConfig('stable')).toEqual({
        productName: 'Psyche Build',
        bundleIdentifier: 'dev.opencoven.psyche',
        appName: 'Psyche Build.app',
      });
    });

    it('returns dev channel identity without overlapping stable values', () => {
      const stable = channelConfig('stable');
      const dev = channelConfig('dev');

      expect(dev).toEqual({
        productName: 'Psyche Build Dev',
        bundleIdentifier: 'dev.opencoven.psyche.dev',
        appName: 'Psyche Build Dev.app',
      });
      expect(dev).not.toBe(stable);
      expect(dev.productName).not.toBe(stable.productName);
      expect(dev.bundleIdentifier).not.toBe(stable.bundleIdentifier);
      expect(dev.appName).not.toBe(stable.appName);
    });

    it('rejects unknown channels', () => {
      expect(() => channelConfig('preview' as never)).toThrow(
        'Unknown build channel "preview"',
      );
    });
  });

  describe('createDevTauriConfig', () => {
    it('creates a full dev config without mutating production values', () => {
      const production = structuredClone(baseTauriConfig);
      const overlay = structuredClone(macosTauriOverlay);
      const productionSnapshot = structuredClone(baseTauriConfig);
      const overlaySnapshot = structuredClone(macosTauriOverlay);

      const dev = createDevTauriConfig(production, overlay);

      expect(dev).toEqual({
        ...productionSnapshot,
        productName: 'Psyche Build Dev',
        identifier: 'dev.opencoven.psyche.dev',
        app: {
          ...productionSnapshot.app,
          ...overlaySnapshot.app,
          windows: [
            {
              ...productionSnapshot.app.windows[0],
              ...overlaySnapshot.app!.windows![0],
              title: 'Psyche Build Dev',
            },
          ],
        },
        bundle: {
          ...productionSnapshot.bundle,
          ...overlaySnapshot.bundle,
        },
      });
      expect(dev.app.windows[0]).toMatchObject({
        label: 'main',
        title: 'Psyche Build Dev',
        transparent: true,
        titleBarStyle: 'Overlay',
        hiddenTitle: true,
      });
      expect(dev).toMatchObject({
        bundle: {
          icon: [
            'icons/32x32.png',
            'icons/128x128.png',
            'icons/128x128@2x.png',
            'icons/icon.icns',
          ],
          macOS: {
            minimumSystemVersion: '12.0',
          },
        },
      });
      expect(dev.build).toEqual(productionSnapshot.build);
      expect(dev.app.security).toEqual(productionSnapshot.app.security);
      expect(production).toEqual(productionSnapshot);
      expect(overlay).toEqual(overlaySnapshot);
    });

    it('fails when the production config has no main window', () => {
      const withoutMain = structuredClone(baseTauriConfig);
      withoutMain.app.windows[0] = {
        ...withoutMain.app.windows[0],
        label: 'secondary',
      };

      expect(() => createDevTauriConfig(withoutMain, macosTauriOverlay)).toThrow(
        'Production Tauri config must contain an app.windows entry labeled "main"',
      );
    });
  });

  describe('command and source helpers', () => {
    it('runs commands with argument arrays and captures string output', async () => {
      const result = await runCommand(process.execPath, [
        '-e',
        'process.stdout.write(process.argv[1]); process.stderr.write("stderr")',
        'release candidate with spaces',
      ]);

      expect(result).toEqual({
        stdout: 'release candidate with spaces',
        stderr: 'stderr',
      });
    });

    it('reports stage, cwd, command failure details, and preserves the cause', async () => {
      const command = process.execPath;
      const failure = await runCommand(command, [
        '-e',
        'process.stdout.write("partial"); process.stderr.write("broken"); process.exit(7)',
      ], {
        cwd: repositoryRoot,
        stage: 'validate generated application',
      }).then(
        () => undefined,
        (error) =>
          error as Error & {
            command?: string;
            cwd?: string;
            stage?: string;
            exitCode?: number;
            stdout?: string;
            stderr?: string;
          },
      );

      expect(failure).toBeDefined();
      expect(failure?.message).toContain('validate generated application');
      expect(failure?.message).toContain(repositoryRoot);
      expect(failure?.message).toContain(command);
      expect(failure?.message).toContain('exit code 7');
      expect(failure?.message).toContain('partial');
      expect(failure?.message).toContain('broken');
      expect(failure?.message).toContain('cause:');
      expect(failure?.command).toBe(command);
      expect(failure?.cwd).toBe(repositoryRoot);
      expect(failure?.stage).toBe('validate generated application');
      expect(failure?.exitCode).toBe(7);
      expect(failure?.stdout).toBe('partial');
      expect(failure?.stderr).toBe('broken');
      expect(failure?.cause).toBeInstanceOf(Error);
    });

    it('reports spawn codes and messages when the executable does not exist', async () => {
      const missingCommand = join(
        createScratchDirectory('missing-command'),
        'does-not-exist',
      );
      const failure = await runCommand(missingCommand, [], {
        cwd: repositoryRoot,
        stage: 'resolve external tool',
      }).then(
        () => undefined,
        (error) =>
          error as Error & {
            code?: string;
            stage?: string;
          },
      );

      expect(failure).toBeDefined();
      expect(failure?.message).toContain('resolve external tool');
      expect(failure?.message).toContain(`spawn code ENOENT`);
      expect(failure?.message).toMatch(/ENOENT|no such file/i);
      expect(failure?.message).toContain('cause:');
      expect(failure?.code).toBe('ENOENT');
      expect(failure?.stage).toBe('resolve external tool');
      expect(failure?.cause).toBeInstanceOf(Error);
    });

    it('reports the terminating signal when a command is killed', async () => {
      const failure = await runCommand(
        process.execPath,
        ['-e', 'process.kill(process.pid, "SIGTERM")'],
        {
          cwd: repositoryRoot,
          stage: 'exercise signal reporting',
        },
      ).then(
        () => undefined,
        (error) =>
          error as Error & {
            signal?: NodeJS.Signals;
            stdout?: string;
            stderr?: string;
          },
      );

      expect(failure).toBeDefined();
      expect(failure?.message).toContain('exercise signal reporting');
      expect(failure?.message).toContain('signal SIGTERM');
      expect(failure?.message).toContain('stdout:\n');
      expect(failure?.message).toContain('stderr:\n');
      expect(failure?.signal).toBe('SIGTERM');
      expect(failure?.stdout).toBe('');
      expect(failure?.stderr).toBe('');
      expect(failure?.cause).toBeInstanceOf(Error);
    });

    it('aborts the active command and preserves detailed abort diagnostics', async () => {
      const controller = new AbortController();
      const startedPath = join(
        createScratchDirectory('run-command-abort'),
        'started',
      );
      const command = runCommand(
        process.execPath,
        [
          '-e',
          `import("node:fs").then(({ writeFileSync }) => {
            process.stdout.write(
              "child started",
              () => writeFileSync(process.argv[1], "started"),
            );
            setTimeout(() => process.exit(0), 250);
          })`,
          startedPath,
        ],
        {
          cwd: repositoryRoot,
          stage: 'exercise command cancellation',
          signal: controller.signal,
        },
      );
      await waitForPaths([startedPath]);
      controller.abort(new Error('test requested command cancellation'));

      const failure = await command.then(
        () => undefined,
        (error) =>
          error as Error & {
            code?: string;
            stdout?: string;
          },
      );

      expect(failure).toBeDefined();
      expect(failure?.message).toContain('exercise command cancellation');
      expect(failure?.message).toMatch(/abort/i);
      expect(failure?.message).toContain('child started');
      expect(failure?.message).toContain('test requested command cancellation');
      expect(failure?.code).toBe('ABORT_ERR');
      expect(failure?.stdout).toEqual(expect.any(String));
      expect(failure?.cause).toBeInstanceOf(Error);
      expect(failure?.message).not.toContain('process-group termination failed');
    });

    it('waits for the aborted command process group before returning', async () => {
      const controller = new AbortController();
      const childPidPath = join(
        createScratchDirectory('run-command-process-group'),
        'child.pid',
      );
      // Scratch directory names are deterministic, so a crashed earlier run can
      // leave a stale (even empty) PID file that would satisfy waitForPaths.
      rmSync(childPidPath, { force: true });
      const command = runCommand(
        process.execPath,
        [
          '-e',
          `Promise.all([
            import("node:child_process"),
            import("node:fs"),
          ]).then(([{ spawn }, { renameSync, writeFileSync }]) => {
            const child = spawn(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              { stdio: "ignore" },
            );
            // Publish the PID atomically and newline-terminated so the reader can
            // never observe a partial number.
            writeFileSync(process.argv[1] + ".tmp", String(child.pid) + "\\n");
            renameSync(process.argv[1] + ".tmp", process.argv[1]);
            setInterval(() => {}, 1000);
          })`,
          childPidPath,
        ],
        {
          cwd: repositoryRoot,
          stage: 'exercise process-group cancellation',
          signal: controller.signal,
        },
      );
      await waitForPaths([childPidPath]);
      const childPid = await readPositivePid(childPidPath);

      try {
        controller.abort(new Error('test requested process-group cancellation'));
        await expect(command).rejects.toThrow(/process-group cancellation|abort/i);
        await waitForProcessToStop(childPid);
      } finally {
        if (processIsAlive(childPid)) {
          assertSignalablePid(childPid);
          process.kill(childPid, 'SIGKILL');
        }
      }
    });

    it('resolves a ref containing spaces as one git argument', async () => {
      const sha = 'a'.repeat(40);
      const execute = vi.fn(
        async (_command: string, _args: readonly string[]): Promise<CommandResult> => ({
          stdout: `${sha}\n`,
          stderr: '',
        }),
      );

      await expect(
        resolveCommit('/repo with spaces', 'release candidate', execute),
      ).resolves.toBe(sha);
      expect(execute).toHaveBeenCalledWith(
        'git',
        [
          '-c',
          'core.warnAmbiguousRefs=true',
          'rev-parse',
          '--verify',
          '--end-of-options',
          'release candidate^{commit}',
        ],
        {
          cwd: '/repo with spaces',
          stage: 'resolve Git ref "release candidate"',
        },
      );
    });

    it('keeps option-like refs after rev-parse end-of-options', async () => {
      const sha = 'a'.repeat(40);
      const execute = vi.fn(
        async (_command: string, _args: readonly string[]): Promise<CommandResult> => ({
          stdout: `${sha}\n`,
          stderr: '',
        }),
      );

      await expect(resolveCommit('/repo', '--help', execute)).resolves.toBe(sha);
      expect(execute).toHaveBeenCalledWith(
        'git',
        [
          '-c',
          'core.warnAmbiguousRefs=true',
          'rev-parse',
          '--verify',
          '--end-of-options',
          '--help^{commit}',
        ],
        {
          cwd: '/repo',
          stage: 'resolve Git ref "--help"',
        },
      );
    });

    it('rejects any successful ref resolution that emits stderr', async () => {
      const sha = 'a'.repeat(40);
      const execute = vi.fn(
        async (_command: string, _args: readonly string[]): Promise<CommandResult> => ({
          stdout: `${sha}\n`,
          stderr: 'avertissement sans texte anglais attendu\n',
        }),
      );

      await expect(resolveCommit('/repo', 'shared-name', execute)).rejects.toThrow(
        /shared-name.*stderr|stderr.*shared-name/i,
      );
    });

    it('rejects an ambiguous ref in a real repository despite disabled repo warnings', async () => {
      const gitRepository = createScratchDirectory('ambiguous-git-ref');
      runGit(gitRepository, ['init', '--quiet']);
      runGit(gitRepository, ['config', 'user.name', 'Psyche Build Tests']);
      runGit(gitRepository, ['config', 'user.email', 'tests@example.invalid']);
      runGit(gitRepository, ['config', 'commit.gpgsign', 'false']);
      runGit(gitRepository, ['config', 'core.warnAmbiguousRefs', 'false']);
      writeFileSync(join(gitRepository, 'tracked.txt'), 'tracked\n', 'utf8');
      runGit(gitRepository, ['add', 'tracked.txt']);
      runGit(gitRepository, ['commit', '--quiet', '-m', 'initial']);
      runGit(gitRepository, ['branch', 'shared-name']);
      runGit(gitRepository, ['tag', 'shared-name']);

      await expect(resolveCommit(gitRepository, 'shared-name')).rejects.toThrow(
        /shared-name.*stderr|stderr.*shared-name/i,
      );
    });

    it('rejects git output that is not a full lowercase commit SHA', async () => {
      const execute = vi.fn(
        async (_command: string, _args: readonly string[]): Promise<CommandResult> => ({
          stdout: 'abc123\n',
          stderr: '',
        }),
      );

      await expect(resolveCommit('/repo', 'main', execute)).rejects.toThrow(
        /full lowercase 40-character commit SHA/i,
      );
    });

    it.each([
      { output: '', expected: false },
      { output: ' M scripts/build-macos-app.mjs\n', expected: true },
    ])('reports dirty=$expected from porcelain output', async ({ output, expected }) => {
      const execute = vi.fn(
        async (_command: string, _args: readonly string[]): Promise<CommandResult> => ({
          stdout: output,
          stderr: '',
        }),
      );

      await expect(sourceIsDirty('/repo', execute)).resolves.toBe(expected);
      expect(execute).toHaveBeenCalledWith('git', ['status', '--porcelain'], {
        cwd: '/repo',
        stage: 'inspect source status',
      });
    });

    it('reads all required bundle identity values with plutil argument arrays', async () => {
      const values: Record<string, string> = {
        CFBundleName: 'Psyche Build',
        CFBundleIdentifier: 'dev.opencoven.psyche',
        CFBundleExecutable: 'psyche-build',
      };
      const execute = vi.fn(
        async (_command: string, args: readonly string[]): Promise<CommandResult> => ({
          stdout: `${values[args[1] ?? '']}\n`,
          stderr: '',
        }),
      );
      const appPath = '/Applications/Psyche Build.app';
      const infoPath = join(appPath, 'Contents', 'Info.plist');

      await expect(readBundleIdentity(appPath, execute)).resolves.toEqual({
        name: 'Psyche Build',
        identifier: 'dev.opencoven.psyche',
        executable: 'psyche-build',
      });
      expect(execute.mock.calls).toEqual([
        [
          'plutil',
          ['-extract', 'CFBundleName', 'raw', '-o', '-', infoPath],
          { stage: 'read plist key CFBundleName' },
        ],
        [
          'plutil',
          ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', infoPath],
          { stage: 'read plist key CFBundleIdentifier' },
        ],
        [
          'plutil',
          ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', infoPath],
          { stage: 'read plist key CFBundleExecutable' },
        ],
      ]);
    });
  });

  describe('writeDevTauriConfig', () => {
    it('atomically writes a complete private config under the temporary parent', async () => {
      const tempRoot = createScratchDirectory('dev-tauri-config');
      const configPath = await writeDevTauriConfig(repositoryRoot, tempRoot);

      expect(resolve(configPath)).toBe(configPath);
      expect(configPath.startsWith(`${tempRoot}/`)).toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual(
        createDevTauriConfig(baseTauriConfig, macosTauriOverlay),
      );
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(tempRoot)).toEqual([configPath.split('/').at(-1)]);
    });
  });

  describe('buildCommandsFor', () => {
    it('returns the exact stable command sequence as fresh tuple arrays', () => {
      const first = buildCommandsFor('stable');
      const second = buildCommandsFor('stable');

      expect(first).toEqual([
        ['pnpm', ['install', '--frozen-lockfile'], '.'],
        ['pnpm', ['test'], '.'],
        ['pnpm', ['typecheck'], '.'],
        ['pnpm', ['build'], '.'],
        ['pnpm', ['smoke:pack'], '.'],
        ['cargo', ['fmt', '--manifest-path', manifestPath, '--check'], '.'],
        ['cargo', ['test', '--manifest-path', manifestPath, '--locked'], '.'],
        ['cargo', ['check', '--manifest-path', manifestPath, '--locked'], '.'],
        ['pnpm', ['build:web'], tauriRelativeCwd],
        ['pnpm', ['exec', 'tauri', 'build', '--bundles', 'app'], tauriRelativeCwd],
      ]);
      expect(first).not.toBe(second);
      first.forEach((command, index) => {
        expect(command).not.toBe(second[index]);
        expect(command[1]).not.toBe(second[index]?.[1]);
      });
    });

    it('returns the exact dev command sequence with the injected absolute config path', () => {
      expect(buildCommandsFor('dev', { devConfigPath })).toEqual([
        ['pnpm', ['build:web'], tauriRelativeCwd],
        [
          'pnpm',
          ['exec', 'tauri', 'build', '--bundles', 'app', '--config', devConfigPath],
          tauriRelativeCwd,
        ],
      ]);
    });

    it('requires a dev config path for dev builds', () => {
      const buildCommandsForRuntime = buildCommandsFor as unknown as (
        channel: 'dev',
        options?: { devConfigPath?: string },
      ) => unknown;

      expect(() => buildCommandsForRuntime('dev')).toThrow(
        'dev builds require a devConfigPath',
      );
    });
  });
});
