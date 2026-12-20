import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCli, runMacosBuild } from '../../scripts/build-macos-app.mjs';
import type { CommandOptions, CommandResult, RunCliDependencies } from '../../scripts/build-macos-app.mjs';
import {
  repositoryRoot,
  scriptPath,
  tauriDirectory,
} from './fixtures.js';

describe('macOS build channels', () => {
  describe('CLI entrypoint', () => {
    it('prints stable install path and exact SHA without a dirty phrase', async () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const runBuild = vi.fn(async () => ({
        channel: 'stable' as const,
        commitSha: 'a'.repeat(40),
        requestedRef: 'release/v1.2.3',
        dirty: false,
        builtAt: '2026-08-10T18:00:00.000Z',
        installedPath: '/Users/test/Applications/Psyche Build.app',
        productName: 'Psyche Build',
        bundleIdentifier: 'dev.opencoven.psyche',
      }));

      await expect(
        runCli(['stable', 'release/v1.2.3'], {
          runBuild,
          stdout: (line: string) => stdout.push(line),
          stderr: (line: string) => stderr.push(line),
        }),
      ).resolves.toBe(0);

      expect(runBuild).toHaveBeenCalledOnce();
      expect(runBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'stable',
          ref: 'release/v1.2.3',
          repositoryRoot,
          signal: expect.any(AbortSignal),
        }),
      );
      expect(stdout).toEqual([
        'Installed Psyche Build at /Users/test/Applications/Psyche Build.app',
        `Source ${'a'.repeat(40)} (clean source)`,
      ]);
      expect(stdout.join('\n')).not.toMatch(/dirty/i);
      expect(stderr).toEqual([]);
    });

    it('prints dev install path, exact SHA, and the dirty phrase for a dirty dev build', async () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const runBuild = vi.fn(async () => ({
        channel: 'dev' as const,
        commitSha: 'b'.repeat(40),
        dirty: true,
        builtAt: '2026-08-10T18:00:00.000Z',
        installedPath: '/Users/test/Applications/Psyche Build Dev.app',
        productName: 'Psyche Build Dev',
        bundleIdentifier: 'dev.opencoven.psyche.dev',
      }));

      await expect(
        runCli(['dev'], {
          runBuild,
          stdout: (line: string) => stdout.push(line),
          stderr: (line: string) => stderr.push(line),
        }),
      ).resolves.toBe(0);

      expect(runBuild).toHaveBeenCalledOnce();
      expect(stdout).toEqual([
        'Installed Psyche Build Dev at /Users/test/Applications/Psyche Build Dev.app',
        `Source ${'b'.repeat(40)} (dirty source)`,
      ]);
      expect(stderr).toEqual([]);
    });

    it('prints CLI errors to stderr without reporting success', async () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const runBuild = vi.fn(async () => {
        throw new Error('build exploded');
      });

      await expect(
        runCli(['dev'], {
          runBuild,
          stdout: (line: string) => stdout.push(line),
          stderr: (line: string) => stderr.push(line),
        }),
      ).resolves.toBe(1);

      expect(runBuild).toHaveBeenCalledOnce();
      expect(stdout).toEqual([]);
      expect(stderr).toEqual(['build exploded']);
    });

    it.each([
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const)(
      'aborts a long stable child on %s, waits for cleanup, and returns %i',
      async (signalName, expectedExitCode) => {
        const signalTarget = new EventEmitter();
        const tempRoot = `/workspace/.build-temp/stable-${signalName.toLowerCase()}`;
        const sourceRoot = join(tempRoot, 'source');
        const expectedCandidate = join(
          sourceRoot,
          'native/desktop/psyche-build-tauri/src-tauri/target/release/bundle/macos',
          'Psyche Build.app',
        );
        const stdout: string[] = [];
        const stderr: string[] = [];
        const events: string[] = [];
        const publish = vi.fn(async () => '/should-not-install');
        let markChildStarted = () => {};
        const childStarted = new Promise<void>((resolveStarted) => {
          markChildStarted = resolveStarted;
        });
        let abortCount = 0;

        const execute = vi.fn(
          async (
            command: string,
            args: readonly string[],
            options: CommandOptions = {},
          ): Promise<CommandResult> => {
            if (command === 'git' && args.includes('rev-parse')) {
              return { stdout: `${'c'.repeat(40)}\n`, stderr: '' };
            }
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'add') {
              events.push('worktree-add');
              return { stdout: '', stderr: '' };
            }
            if (command === 'pnpm' && args[0] === 'install') {
              events.push('stable-child-started');
              markChildStarted();
              if (!options.signal) {
                throw new Error('stable child did not receive an AbortSignal');
              }
              await new Promise<never>((_resolve, reject) => {
                options.signal?.addEventListener(
                  'abort',
                  () => {
                    abortCount += 1;
                    events.push('stable-child-aborted');
                    reject(
                      new Error(
                        `Stage: long stable child\nCommand: pnpm install\n` +
                          `cause: aborted by ${signalName}`,
                      ),
                    );
                  },
                  { once: true },
                );
              });
            }
            if (command === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
              events.push(`worktree-remove:${args.join(' ')}`);
              expect(options.signal).toBeUndefined();
              return { stdout: '', stderr: '' };
            }
            return { stdout: '', stderr: '' };
          },
        );
        const removePath = vi.fn(async (targetPath: string) => {
          events.push(`remove:${targetPath}`);
        });
        const runBuild = vi.fn(async (options: Parameters<typeof runMacosBuild>[0]) =>
          runMacosBuild(options, {
            execute,
            makeTemporaryDirectory: async () => tempRoot,
            removePath,
            publishBuildChannel: publish,
          }),
        );

        const completion = runCli(['stable', 'release/v1'], {
          runBuild,
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
          signalTarget,
        } as RunCliDependencies);

        await childStarted;
        signalTarget.emit(signalName, signalName);
        signalTarget.emit(signalName, signalName);

        await expect(completion).resolves.toBe(expectedExitCode);
        expect(abortCount).toBe(1);
        expect(events).toContain('stable-child-aborted');
        expect(events).toContain(
          `worktree-remove:worktree remove --force ${sourceRoot}`,
        );
        expect(events.indexOf('stable-child-aborted')).toBeLessThan(
          events.indexOf(`worktree-remove:worktree remove --force ${sourceRoot}`),
        );
        expect(
          removePath.mock.calls.filter(([targetPath]) => targetPath === tempRoot),
        ).toHaveLength(1);
        expect(publish).not.toHaveBeenCalled();
        expect(stdout).toEqual([]);
        expect(stderr.join('\n')).toContain('long stable child');
        expect(stderr.join('\n')).toContain(`aborted by ${signalName}`);
        expect(signalTarget.listenerCount('SIGINT')).toBe(0);
        expect(signalTarget.listenerCount('SIGTERM')).toBe(0);
      },
    );

    it('removes cancellation listeners after normal completion', async () => {
      const signalTarget = new EventEmitter();
      let receivedSignal: AbortSignal | undefined;
      const runBuild = vi.fn(async (options: Parameters<typeof runMacosBuild>[0]) => {
        receivedSignal = options.signal;
        return {
          channel: 'dev' as const,
          commitSha: 'd'.repeat(40),
          dirty: false,
          builtAt: '2026-08-10T18:00:00.000Z',
          installedPath: '/Users/test/Applications/Psyche Build Dev.app',
          productName: 'Psyche Build Dev',
          bundleIdentifier: 'dev.opencoven.psyche.dev',
        };
      });

      await expect(
        runCli(['dev'], {
          runBuild,
          stdout: () => {},
          stderr: () => {},
          signalTarget,
        } as RunCliDependencies),
      ).resolves.toBe(0);

      expect(receivedSignal).toBeInstanceOf(AbortSignal);
      expect(signalTarget.listenerCount('SIGINT')).toBe(0);
      expect(signalTarget.listenerCount('SIGTERM')).toBe(0);
    });

    it('names the missing stable ref on stderr, exits nonzero, and prints no install success', () => {
      const result = spawnSync('node', [scriptPath, 'stable'], {
        cwd: tauriDirectory,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('Installed');
      expect(result.stderr).toMatch(/stable.*ref/i);
    });
  });
});
