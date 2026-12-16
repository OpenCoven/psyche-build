import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildCommandsFor, channelConfig, runCommand, runMacosBuild } from '../../scripts/build-macos-app.mjs';
import type {
  BuildProvenance,
  BundleIdentity,
  CommandOptions,
  CommandResult,
  Runner,
  RunMacosBuildDependencies,
  SmokeLaunchOverrides,
} from '../../scripts/build-macos-app.mjs';
import { createScratchDirectory, readAppMarker, runGit } from './fixtures.js';

describe('macOS build channels', () => {
  describe('runMacosBuild', () => {
    it('rejects a blank stable ref before running Git or creating a worktree', async () => {
      const execute = vi.fn<Runner>();
      const makeTemporaryDirectory = vi.fn(() => 'unused');
      await expect(runMacosBuild(
        { channel: 'stable', ref: '   ' },
        { execute, makeTemporaryDirectory },
      )).rejects.toThrow('stable builds require a nonblank Git ref');
      expect(execute).not.toHaveBeenCalled();
      expect(makeTemporaryDirectory).not.toHaveBeenCalled();
    });

    const stableSha = 'a'.repeat(40);
    const devSha = 'b'.repeat(40);
    const builtAt = '2026-08-10T18:00:00.000Z';
    const virtualRepository = '/workspace/psyche-build';
    const virtualHome = '/Users/test';
    const stableIdentity: BundleIdentity = {
      name: 'Psyche Build',
      identifier: 'dev.opencoven.psyche',
      executable: 'psyche-build',
    };
    const devIdentity: BundleIdentity = {
      name: 'Psyche Build Dev',
      identifier: 'dev.opencoven.psyche.dev',
      executable: 'psyche-build-dev',
    };

    function createCommittedSource(label: string): string {
      const sourceRoot = createScratchDirectory(label);
      runGit(sourceRoot, ['init', '--quiet']);
      runGit(sourceRoot, ['config', 'user.name', 'Psyche Build Tests']);
      runGit(sourceRoot, ['config', 'user.email', 'tests@example.invalid']);
      runGit(sourceRoot, ['config', 'commit.gpgsign', 'false']);
      writeFileSync(join(sourceRoot, 'tracked.txt'), 'committed source\n', 'utf8');
      runGit(sourceRoot, ['add', 'tracked.txt']);
      runGit(sourceRoot, ['commit', '--quiet', '-m', 'initial source']);
      return sourceRoot;
    }

    async function runDevBuildWithSourceMutation(
      label: string,
      prepare: (sourceRoot: string) => void,
      mutateDuringBuild: (sourceRoot: string) => void,
    ) {
      const sourceRoot = createCommittedSource(label);
      const tempRoot = createScratchDirectory(`${label}-temp`);
      const snapshotPath = join(tempRoot, 'snapshot', 'Psyche Build Dev.app');
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build Dev.app');
      prepare(sourceRoot);
      const publish = vi.fn(async () => installedPath);

      const completion = runMacosBuild(
        { channel: 'dev', repositoryRoot: sourceRoot },
        {
          execute: runCommand,
          makeTemporaryDirectory: async () => tempRoot,
          removePath: async (targetPath) => {
            rmSync(targetPath, { recursive: true, force: true });
          },
          writeDevTauriConfig: async () => join(tempRoot, 'dev.json'),
          buildDevAppSnapshot: async () => {
            mutateDuringBuild(sourceRoot);
            return { snapshotPath, identity: devIdentity };
          },
          publishBuildChannel: publish,
          now: () => new Date(builtAt),
          homeDir: virtualHome,
        },
      );

      return { completion, publish, tempRoot };
    }

    it('runs the exact stable workflow in an isolated source child and records provenance', async () => {
      const tempRoot = '/workspace/.build-temp/stable-1';
      const sourceRoot = join(tempRoot, 'source');
      const bundleDir = join(
        sourceRoot,
        'native/desktop/psyche-build-tauri/src-tauri/target/release/bundle/macos',
      );
      const candidate = join(bundleDir, 'Psyche Build.app');
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build.app');
      const events: string[] = [];
      const execute = vi.fn(
        async (
          command: string,
          args: readonly string[],
          _options: CommandOptions = {},
        ): Promise<CommandResult> => {
          events.push(`command:${command}:${args.join(' ')}`);
          if (command === 'git' && args.includes('rev-parse')) {
            return { stdout: `${stableSha}\n`, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      );
      const removePath = vi.fn(async (targetPath: string) => {
        events.push(`remove:${targetPath}`);
      });
      const readIdentity = vi.fn(
        async (_appPath: string, _execute?: Runner): Promise<BundleIdentity> => stableIdentity,
      );
      const smokeLaunch = vi.fn(
        async (_appPath: string, _overrides: SmokeLaunchOverrides): Promise<void> => {},
      );
      const publish = vi.fn(
        async (
          publishedCandidate: string,
          requestedConfig: ReturnType<typeof channelConfig>,
          record: BuildProvenance,
          overrides?: { homeDir?: string },
        ) => {
          expect(publishedCandidate).toBe(candidate);
          expect(requestedConfig).toEqual(channelConfig('stable'));
          expect(record.installedPath).toBe(installedPath);
          expect(overrides).toEqual({ homeDir: virtualHome });
          return installedPath;
        },
      );
      const dependencies = {
        execute,
        makeTemporaryDirectory: vi.fn(async () => tempRoot),
        removePath,
        findCandidateApp: vi.fn(async () => candidate),
        readBundleIdentity: readIdentity,
        smokeLaunchBundle: smokeLaunch,
        publishBuildChannel: publish,
        now: () => new Date(builtAt),
        homeDir: virtualHome,
      } satisfies RunMacosBuildDependencies;

      const result = await runMacosBuild(
        {
          channel: 'stable',
          ref: 'release candidate',
          repositoryRoot: virtualRepository,
        },
        dependencies,
      );

      const expectedBuildCalls = buildCommandsFor('stable').map(([command, args, relativeCwd]) => [
        command,
        args,
        {
          cwd: resolve(sourceRoot, relativeCwd),
          stage: `run stable validation/build command: ${command} ${args.join(' ')}`,
        },
      ]);
      expect(execute.mock.calls).toEqual([
        [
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
            cwd: virtualRepository,
            stage: 'resolve Git ref "release candidate"',
          },
        ],
        [
          'git',
          ['worktree', 'add', '--detach', sourceRoot, stableSha],
          {
            cwd: virtualRepository,
            stage: 'add stable worktree',
          },
        ],
        ...expectedBuildCalls,
        [
          'git',
          ['worktree', 'remove', '--force', sourceRoot],
          {
            cwd: virtualRepository,
            stage: 'remove stable worktree',
          },
        ],
      ]);
      expect(sourceRoot).not.toBe(tempRoot);
      expect(events.indexOf(`remove:${candidate}`)).toBeLessThan(
        events.indexOf('command:pnpm:install --frozen-lockfile'),
      );
      expect(dependencies.findCandidateApp).toHaveBeenCalledWith(
        bundleDir,
        'Psyche Build.app',
      );
      expect(readIdentity.mock.calls.map(([appPath]) => appPath)).toEqual([candidate]);
      expect(smokeLaunch).toHaveBeenCalledWith(candidate, {
        executableName: stableIdentity.executable,
      });
      expect(removePath).toHaveBeenLastCalledWith(tempRoot);
      expect(publish).toHaveBeenCalledWith(
        candidate,
        channelConfig('stable'),
        {
          channel: 'stable',
          commitSha: stableSha,
          requestedRef: 'release candidate',
          dirty: false,
          builtAt,
          installedPath,
          productName: 'Psyche Build',
          bundleIdentifier: 'dev.opencoven.psyche',
        },
        { homeDir: virtualHome },
      );
      expect(result).toEqual({
        channel: 'stable',
        commitSha: stableSha,
        requestedRef: 'release candidate',
        dirty: false,
        builtAt,
        installedPath,
        productName: 'Psyche Build',
        bundleIdentifier: 'dev.opencoven.psyche',
      });
    });

    it('force-removes only its added stable worktree after failure and does not install', async () => {
      const tempRoot = '/workspace/.build-temp/stable-failure';
      const sourceRoot = join(tempRoot, 'source');
      const publish = vi.fn(async (): Promise<string> => {
        throw new Error('publication should not run');
      });
      const execute = vi.fn(
        async (
          command: string,
          args: readonly string[],
          _options: CommandOptions = {},
        ): Promise<CommandResult> => {
          if (command === 'git' && args.includes('rev-parse')) {
            return { stdout: `${stableSha}\n`, stderr: '' };
          }
          if (command === 'pnpm' && args[0] === 'install') {
            throw new Error('build command failed');
          }
          return { stdout: '', stderr: '' };
        },
      );

      await expect(
        runMacosBuild(
          {
            channel: 'stable',
            ref: 'origin/release',
            repositoryRoot: virtualRepository,
          },
          {
            execute,
            makeTemporaryDirectory: async () => tempRoot,
            removePath: async () => {},
            publishBuildChannel: publish,
          },
        ),
      ).rejects.toThrow('build command failed');

      expect(
        execute.mock.calls.filter(([command, args]) => command === 'git' && args[0] === 'worktree'),
      ).toEqual([
        [
          'git',
          ['worktree', 'add', '--detach', sourceRoot, stableSha],
          { cwd: virtualRepository, stage: 'add stable worktree' },
        ],
        [
          'git',
          ['worktree', 'remove', '--force', sourceRoot],
          { cwd: virtualRepository, stage: 'remove stable worktree' },
        ],
      ]);
      expect(execute.mock.calls.flatMap(([, args]) => args)).not.toContain('prune');
      expect(publish).not.toHaveBeenCalled();
    });

    it('builds dev from the current checkout with a temporary config and no stable-only gates', async () => {
      const tempRoot = '/workspace/.build-temp/dev-1';
      const configPath = join(tempRoot, 'tauri.dev.json');
      const bundleDir = join(
        virtualRepository,
        'native/desktop/psyche-build-tauri/src-tauri/target/release/bundle/macos',
      );
      const candidate = join(bundleDir, 'Psyche Build Dev.app');
      const snapshot = join(tempRoot, 'dev-snapshot', 'Psyche Build Dev.app');
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build Dev.app');
      const execute = vi.fn(
        async (
          command: string,
          args: readonly string[],
          _options: CommandOptions = {},
        ): Promise<CommandResult> => {
          if (command === 'git' && args.includes('rev-parse')) {
            return { stdout: `${devSha}\n`, stderr: '' };
          }
          if (command === 'git' && args[0] === 'status') {
            return { stdout: ' M scripts/build-macos-app.mjs\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      );
      const smokeLaunch = vi.fn(
        async (_appPath: string, _overrides: SmokeLaunchOverrides): Promise<void> => {},
      );
      const publish = vi.fn(async () => installedPath);
      const dependencies = {
        execute,
        makeTemporaryDirectory: vi.fn(async () => tempRoot),
        removePath: vi.fn(async () => {}),
        writeDevTauriConfig: vi.fn(async () => configPath),
        buildDevAppSnapshot: vi.fn(async () => ({
          snapshotPath: snapshot,
          identity: devIdentity,
        })),
        smokeLaunchBundle: smokeLaunch,
        publishBuildChannel: publish,
        now: () => new Date(builtAt),
        homeDir: virtualHome,
      } satisfies RunMacosBuildDependencies;

      const result = await runMacosBuild(
        { channel: 'dev', repositoryRoot: virtualRepository },
        dependencies,
      );

      expect(dependencies.writeDevTauriConfig).toHaveBeenCalledWith(
        virtualRepository,
        tempRoot,
      );
      const sourceStatusCalls = execute.mock.calls.filter(
        ([command, args]) => command === 'git' && args[0] === 'status',
      );
      expect(sourceStatusCalls).toHaveLength(2);
      for (const [, args, options] of sourceStatusCalls) {
        expect(args).toEqual(expect.arrayContaining([
          '--porcelain=v2',
          '--untracked-files=all',
          ':(top,glob,exclude)**/target/**',
          ':(top,glob,exclude)**/node_modules/**',
          ':(top,glob,exclude)native/desktop/psyche-build-tauri/web/*.bundle.js',
        ]));
        expect(options).toEqual({
          cwd: virtualRepository,
          stage: 'capture dev source status',
        });
      }
      expect(
        execute.mock.calls.filter(
          ([command, args]) => command === 'git' && args.includes('rev-parse'),
        ),
      ).toHaveLength(2);
      expect(execute.mock.calls.flatMap(([, args]) => args)).not.toContain('worktree');
      expect(execute.mock.calls.flatMap(([, args]) => args)).not.toContain('test');
      expect(smokeLaunch).not.toHaveBeenCalled();
      expect(dependencies.removePath).toHaveBeenLastCalledWith(tempRoot);
      expect(dependencies.buildDevAppSnapshot).toHaveBeenCalledWith(
        {
          sourceRoot: virtualRepository,
          tempRoot,
          devConfigPath: configPath,
        },
        { execute },
      );
      expect(publish).toHaveBeenCalledWith(
        snapshot,
        channelConfig('dev'),
        {
          channel: 'dev',
          commitSha: devSha,
          dirty: true,
          builtAt,
          installedPath,
          productName: 'Psyche Build Dev',
          bundleIdentifier: 'dev.opencoven.psyche.dev',
        },
        { homeDir: virtualHome },
      );
      expect(result).toEqual({
        channel: 'dev',
        commitSha: devSha,
        dirty: true,
        builtAt,
        installedPath,
        productName: 'Psyche Build Dev',
        bundleIdentifier: 'dev.opencoven.psyche.dev',
      });
    });

    it('uses the locked dev snapshot builder by default and publishes only its snapshot', async () => {
      const sourceRoot = createScratchDirectory('run-dev-default-source');
      const tempRoot = createScratchDirectory('run-dev-default-temp');
      const configPath = join(tempRoot, 'tauri.dev.json');
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build Dev.app');
      const identity: BundleIdentity = {
        name: 'Psyche Build Dev',
        identifier: 'dev.opencoven.psyche.dev',
        executable: 'psyche-build-dev',
      };
      let snapshotPath = '';
      const execute = vi.fn(
        async (
          command: string,
          args: readonly string[],
        ): Promise<CommandResult> => {
          if (command === 'git' && args.includes('rev-parse')) {
            return { stdout: `${devSha}\n`, stderr: '' };
          }
          if (command === 'git' && args[0] === 'status') {
            return { stdout: '', stderr: '' };
          }
          if (command === '/usr/bin/lockf') {
            const inputPath = String(args.at(-1));
            const input = JSON.parse(readFileSync(inputPath, 'utf8')) as {
              snapshotPath: string;
            };
            snapshotPath = input.snapshotPath;
            mkdirSync(join(snapshotPath, 'Contents'), { recursive: true });
            writeFileSync(join(snapshotPath, 'Contents', 'marker.txt'), 'snapshot', 'utf8');
            return {
              stdout: `${JSON.stringify({ snapshotPath, identity })}\n`,
              stderr: '',
            };
          }
          if (command === 'git') {
            return { stdout: '', stderr: '' };
          }
          throw new Error(`Unexpected direct dev command: ${command} ${args.join(' ')}`);
        },
      );
      const publish = vi.fn(async (publishedCandidate: string) => {
        expect(readAppMarker(publishedCandidate)).toBe('snapshot');
        return installedPath;
      });

      const result = await runMacosBuild(
        { channel: 'dev', repositoryRoot: sourceRoot },
        {
          execute,
          makeTemporaryDirectory: async () => tempRoot,
          removePath: async (targetPath) => {
            rmSync(targetPath, { recursive: true, force: true });
          },
          writeDevTauriConfig: async () => configPath,
          publishBuildChannel: publish,
          now: () => new Date(builtAt),
          homeDir: virtualHome,
        },
      );

      expect(snapshotPath).toContain(`${tempRoot}/.dev-build.snapshot-`);
      expect(publish).toHaveBeenCalledWith(
        snapshotPath,
        channelConfig('dev'),
        {
          channel: 'dev',
          commitSha: devSha,
          dirty: false,
          builtAt,
          installedPath,
          productName: 'Psyche Build Dev',
          bundleIdentifier: 'dev.opencoven.psyche.dev',
        },
        { homeDir: virtualHome },
      );
      expect(execute.mock.calls.some(([command]) => command === 'pnpm')).toBe(false);
      expect(result.installedPath).toBe(installedPath);
      expect(existsSync(tempRoot)).toBe(false);
    });

    it('rejects a dev snapshot when clean source advances to a new commit', async () => {
      const { completion, publish, tempRoot } = await runDevBuildWithSourceMutation(
        'dev-source-new-commit',
        () => {},
        (sourceRoot) => {
          writeFileSync(join(sourceRoot, 'tracked.txt'), 'new committed source\n', 'utf8');
          runGit(sourceRoot, ['add', 'tracked.txt']);
          runGit(sourceRoot, ['commit', '--quiet', '-m', 'source changed during build']);
        },
      );

      await expect(completion).rejects.toThrow(/dev source changed.*build|build.*dev source changed/i);
      expect(publish).not.toHaveBeenCalled();
      expect(existsSync(tempRoot)).toBe(false);
    });

    it('rejects changed dirty content even when status and paths stay the same', async () => {
      const { completion, publish, tempRoot } = await runDevBuildWithSourceMutation(
        'dev-source-dirty-content',
        (sourceRoot) => {
          writeFileSync(join(sourceRoot, 'tracked.txt'), 'dirty version one\n', 'utf8');
        },
        (sourceRoot) => {
          writeFileSync(join(sourceRoot, 'tracked.txt'), 'dirty version two\n', 'utf8');
        },
      );

      await expect(completion).rejects.toThrow(/dev source changed.*build|build.*dev source changed/i);
      expect(publish).not.toHaveBeenCalled();
      expect(existsSync(tempRoot)).toBe(false);
    });

    it('rejects changed untracked content even when its status and path stay the same', async () => {
      const { completion, publish, tempRoot } = await runDevBuildWithSourceMutation(
        'dev-source-untracked-content',
        (sourceRoot) => {
          writeFileSync(join(sourceRoot, 'draft.txt'), 'untracked version one\n', 'utf8');
        },
        (sourceRoot) => {
          writeFileSync(join(sourceRoot, 'draft.txt'), 'untracked version two\n', 'utf8');
        },
      );

      await expect(completion).rejects.toThrow(/dev source changed.*build|build.*dev source changed/i);
      expect(publish).not.toHaveBeenCalled();
      expect(existsSync(tempRoot)).toBe(false);
    });

    it('rejects changed source metadata even when content and status stay the same', async () => {
      const firstTimestamp = new Date('2026-08-10T18:00:00.000Z');
      const secondTimestamp = new Date('2026-08-10T18:00:05.000Z');
      const { completion, publish, tempRoot } = await runDevBuildWithSourceMutation(
        'dev-source-metadata',
        (sourceRoot) => {
          const trackedPath = join(sourceRoot, 'tracked.txt');
          writeFileSync(trackedPath, 'dirty content\n', 'utf8');
          utimesSync(trackedPath, firstTimestamp, firstTimestamp);
        },
        (sourceRoot) => {
          const trackedPath = join(sourceRoot, 'tracked.txt');
          utimesSync(trackedPath, secondTimestamp, secondTimestamp);
        },
      );

      await expect(completion).rejects.toThrow(/dev source changed.*build|build.*dev source changed/i);
      expect(publish).not.toHaveBeenCalled();
      expect(existsSync(tempRoot)).toBe(false);
    });

    it('allows build:web to change tracked generated bundles without rejecting publication', async () => {
      const generatedBundle =
        'native/desktop/psyche-build-tauri/web/editor.bundle.js';
      const sourceRoot = createCommittedSource('dev-source-generated-output');
      mkdirSync(join(sourceRoot, 'native/desktop/psyche-build-tauri/web'), {
        recursive: true,
      });
      writeFileSync(join(sourceRoot, generatedBundle), 'generated version one\n', 'utf8');
      runGit(sourceRoot, ['add', generatedBundle]);
      runGit(sourceRoot, ['commit', '--quiet', '-m', 'add generated bundle']);
      const tempRoot = createScratchDirectory('dev-source-generated-output-temp');
      const snapshotPath = join(tempRoot, 'snapshot', 'Psyche Build Dev.app');
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build Dev.app');
      const publish = vi.fn(async () => installedPath);

      await expect(
        runMacosBuild(
          { channel: 'dev', repositoryRoot: sourceRoot },
          {
            execute: runCommand,
            makeTemporaryDirectory: async () => tempRoot,
            removePath: async (targetPath) => {
              rmSync(targetPath, { recursive: true, force: true });
            },
            writeDevTauriConfig: async () => join(tempRoot, 'dev.json'),
            buildDevAppSnapshot: async () => {
              writeFileSync(
                join(sourceRoot, generatedBundle),
                'generated version two\n',
                'utf8',
              );
              return { snapshotPath, identity: devIdentity };
            },
            publishBuildChannel: publish,
            now: () => new Date(builtAt),
            homeDir: virtualHome,
          },
        ),
      ).resolves.toMatchObject({
        channel: 'dev',
        dirty: false,
      });

      expect(publish).toHaveBeenCalledOnce();
      expect(existsSync(tempRoot)).toBe(false);
    });

    it('does not install or record provenance when a dev build command fails and cleans the config root', async () => {
      const tempRoot = '/workspace/.build-temp/dev-build-failure';
      const configPath = join(tempRoot, 'tauri.dev.json');
      const removePath = vi.fn(async () => {});
      const publish = vi.fn(async () => '/should-not-publish');

      await expect(
        runMacosBuild(
          { channel: 'dev', repositoryRoot: virtualRepository },
          {
            execute: async (command, args) => {
              if (command === 'git' && args.includes('rev-parse')) {
                return { stdout: `${devSha}\n`, stderr: '' };
              }
              return { stdout: '', stderr: '' };
            },
            makeTemporaryDirectory: async () => tempRoot,
            removePath,
            writeDevTauriConfig: async () => configPath,
            buildDevAppSnapshot: async () => {
              throw new Error('dev build failed');
            },
            publishBuildChannel: publish,
          },
        ),
      ).rejects.toThrow('dev build failed');

      expect(publish).not.toHaveBeenCalled();
      expect(removePath).toHaveBeenLastCalledWith(tempRoot);
    });

    it('does not install or record provenance when dev bundle identity fails and cleans the config root', async () => {
      const tempRoot = '/workspace/.build-temp/dev-identity-failure';
      const configPath = join(tempRoot, 'tauri.dev.json');
      const candidate = join(
        virtualRepository,
        'native/desktop/psyche-build-tauri/src-tauri/target/release/bundle/macos',
        'Psyche Build Dev.app',
      );
      const removePath = vi.fn(async () => {});
      const publish = vi.fn(async () => '/should-not-publish');

      await expect(
        runMacosBuild(
          { channel: 'dev', repositoryRoot: virtualRepository },
          {
            execute: async (command, args) => {
              if (command === 'git' && args.includes('rev-parse')) {
                return { stdout: `${devSha}\n`, stderr: '' };
              }
              return { stdout: '', stderr: '' };
            },
            makeTemporaryDirectory: async () => tempRoot,
            removePath,
            writeDevTauriConfig: async () => configPath,
            buildDevAppSnapshot: async () => {
              throw new Error(
                `Bundle identity mismatch for "${candidate}": wrong stable identity`,
              );
            },
            publishBuildChannel: publish,
          },
        ),
      ).rejects.toThrow(/Bundle identity mismatch/);

      expect(publish).not.toHaveBeenCalled();
      expect(removePath).toHaveBeenLastCalledWith(tempRoot);
    });

    it('leaves an installed app in place when provenance writing fails', async () => {
      const tempRoot = '/workspace/.build-temp/dev-provenance-failure';
      const candidate = '/workspace/Psyche Build Dev.app';
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build Dev.app');
      let installed = false;

      await expect(
        runMacosBuild(
          { channel: 'dev', repositoryRoot: virtualRepository },
          {
            execute: async (command, args) => {
              if (command === 'git' && args.includes('rev-parse')) {
                return { stdout: `${devSha}\n`, stderr: '' };
              }
              return { stdout: '', stderr: '' };
            },
            makeTemporaryDirectory: async () => tempRoot,
            removePath: async () => {},
            writeDevTauriConfig: async () => join(tempRoot, 'dev.json'),
            buildDevAppSnapshot: async () => ({
              snapshotPath: candidate,
              identity: devIdentity,
            }),
            publishBuildChannel: async () => {
              installed = true;
              throw new Error(
                `App installed at "${installedPath}", but build provenance publication failed: ` +
                  'provenance write failed',
              );
            },
            homeDir: virtualHome,
          },
        ),
      ).rejects.toThrow('provenance write failed');

      expect(installed).toBe(true);
    });

    it('reports both a primary failure and stable worktree cleanup failure', async () => {
      const tempRoot = '/workspace/.build-temp/stable-double-failure';

      const error = await runMacosBuild(
        {
          channel: 'stable',
          ref: 'origin/release',
          repositoryRoot: virtualRepository,
        },
        {
          execute: async (command, args) => {
            if (command === 'git' && args.includes('rev-parse')) {
              return { stdout: `${stableSha}\n`, stderr: '' };
            }
            if (command === 'pnpm') {
              throw new Error('primary build failure');
            }
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
              throw new Error('worktree cleanup failure');
            }
            return { stdout: '', stderr: '' };
          },
          makeTemporaryDirectory: async () => tempRoot,
          removePath: async () => {},
        },
      ).then(
        () => undefined,
        (failure) => failure as Error,
      );

      expect(error).toBeInstanceOf(AggregateError);
      expect(error?.message).toContain('primary build failure');
      expect(error?.message).toContain('worktree cleanup failure');
      expect(error?.cause).toBeInstanceOf(Error);
      expect((error?.cause as Error).message).toBe('primary build failure');
    });

    it('fails when temporary-parent cleanup fails after a successful operation', async () => {
      const tempRoot = '/workspace/.build-temp/dev-cleanup-failure';
      const installedPath = join(virtualHome, 'Applications', 'Psyche Build Dev.app');

      await expect(
        runMacosBuild(
          { channel: 'dev', repositoryRoot: virtualRepository },
          {
            execute: async (command, args) => {
              if (command === 'git' && args.includes('rev-parse')) {
                return { stdout: `${devSha}\n`, stderr: '' };
              }
              return { stdout: '', stderr: '' };
            },
            makeTemporaryDirectory: async () => tempRoot,
            removePath: async (targetPath) => {
              if (targetPath === tempRoot) {
                throw new Error('temporary parent cleanup failed');
              }
            },
            writeDevTauriConfig: async () => join(tempRoot, 'dev.json'),
            findCandidateApp: async () => '/workspace/Psyche Build Dev.app',
            readBundleIdentity: async () => devIdentity,
            publishBuildChannel: async () => installedPath,
            homeDir: virtualHome,
          },
        ),
      ).rejects.toThrow('temporary parent cleanup failed');
    });
  });
});
