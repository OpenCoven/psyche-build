import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeBuildProvenance } from '../../scripts/build-macos-app.mjs';
import type { BuildProvenance, CommandOptions, CommandResult } from '../../scripts/build-macos-app.mjs';
import {
  provenanceHelperPath,
  createScratchDirectory,
  spawnProvenanceWriter,
  spawnLockfProcess,
  waitForPaths,
} from './fixtures.js';

describe('macOS build channels', () => {
  describe('writeBuildProvenance', () => {
    const stableRecord = {
      channel: 'stable' as const,
      commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      requestedRef: 'origin/release/v1.2.3',
      dirty: false,
      builtAt: '2026-08-10T10:00:00.000Z',
      installedPath: '/Users/test/Applications/Psyche Build.app',
      productName: 'Psyche Build',
      bundleIdentifier: 'dev.opencoven.psyche',
    };
    const devRecord = {
      channel: 'dev' as const,
      commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      dirty: true,
      builtAt: '2026-08-10T11:00:00.000Z',
      installedPath: '/Users/test/Applications/Psyche Build Dev.app',
      productName: 'Psyche Build Dev',
      bundleIdentifier: 'dev.opencoven.psyche.dev',
    };

    it.each([
      {
        name: 'unknown channel',
        record: { ...devRecord, channel: 'preview' },
        errorPattern: /channel must be "stable" or "dev"/i,
      },
      {
        name: 'stable record without requestedRef',
        record: (({ requestedRef: _requestedRef, ...record }) => record)(stableRecord),
        errorPattern: /stable.*requestedRef.*nonblank/i,
      },
      {
        name: 'stable record with blank requestedRef',
        record: { ...stableRecord, requestedRef: '   ' },
        errorPattern: /stable.*requestedRef.*nonblank/i,
      },
      {
        name: 'dev record with requestedRef',
        record: { ...devRecord, requestedRef: 'HEAD' },
        errorPattern: /dev.*requestedRef.*forbidden/i,
      },
      {
        name: 'stable record with an unknown field',
        record: { ...stableRecord, futureField: true },
        errorPattern: /stable.*unknown field "futureField"/i,
      },
      {
        name: 'dev record with an unknown field',
        record: { ...devRecord, futureField: true },
        errorPattern: /dev.*unknown field "futureField"/i,
      },
      {
        name: 'uppercase commit SHA',
        record: { ...devRecord, commitSha: 'B'.repeat(40) },
        errorPattern: /lowercase hexadecimal commitSha/i,
      },
      {
        name: 'non-boolean dirty state',
        record: { ...devRecord, dirty: 'yes' },
        errorPattern: /boolean dirty/i,
      },
      {
        name: 'non-canonical build timestamp',
        record: { ...devRecord, builtAt: '2026-08-10T11:00:00Z' },
        errorPattern: /exact ISO timestamp/i,
      },
      {
        name: 'relative installed path',
        record: { ...devRecord, installedPath: 'Applications/Psyche Build Dev.app' },
        errorPattern: /absolute installedPath/i,
      },
      {
        name: 'wrong installed app name',
        record: { ...devRecord, installedPath: '/Users/test/Applications/Psyche Build.app' },
        errorPattern: /installedPath.*Psyche Build Dev\.app/i,
      },
      {
        name: 'wrong product name',
        record: { ...devRecord, productName: 'Psyche Build' },
        errorPattern: /productName="Psyche Build Dev"/i,
      },
      {
        name: 'wrong bundle identifier',
        record: { ...devRecord, bundleIdentifier: 'dev.opencoven.psyche' },
        errorPattern: /bundleIdentifier="dev\.opencoven\.psyche\.dev"/i,
      },
    ])('rejects an incoming $name before creating state', async ({ record, errorPattern }) => {
      const homeDir = createScratchDirectory('provenance-invalid-incoming');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');

      await expect(
        writeBuildProvenance(record as unknown as BuildProvenance, { homeDir }),
      ).rejects.toThrow(errorPattern);
      expect(existsSync(stateDir)).toBe(false);
    });

    it('invokes lockf with an exact argument array and never puts record JSON on the command line', async () => {
      const homeDir = createScratchDirectory('provenance-lockf-arguments');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const statePath = join(stateDir, 'builds.json');
      const inputPath = join(stateDir, '.builds.json.input-fixed-input.json');
      const lockPath = `${statePath}.lock`;
      const execute = vi.fn(async (
        _command: string,
        _args: readonly string[],
        _options?: CommandOptions,
      ): Promise<CommandResult> => ({ stdout: '', stderr: '' }));

      await expect(
        writeBuildProvenance(devRecord, {
          homeDir,
          execute,
          lockTimeoutSeconds: 7,
          randomUUID: () => 'fixed-input',
        }),
      ).resolves.toBe(statePath);

      expect(execute).toHaveBeenCalledWith(
        '/usr/bin/lockf',
        [
          '-k',
          '-t',
          '7',
          lockPath,
          process.execPath,
          provenanceHelperPath,
          statePath,
          inputPath,
        ],
        { stage: 'write build provenance' },
      );
      const invokedArgs = execute.mock.calls[0]?.[1] ?? [];
      expect(invokedArgs).not.toContain(JSON.stringify(devRecord));
      expect(invokedArgs.every((argument) => !argument.includes(devRecord.commitSha))).toBe(true);
    });

    it('writes a unique mode-0600 private input file and removes only that input', async () => {
      const homeDir = createScratchDirectory('provenance-private-input');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const inputPath = join(stateDir, '.builds.json.input-private-input.json');
      const removedPaths: string[] = [];
      const execute = vi.fn(async (
        _command: string,
        args: readonly string[],
      ): Promise<CommandResult> => {
        expect(args.at(-1)).toBe(inputPath);
        expect(statSync(inputPath).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(inputPath, 'utf8'))).toEqual(devRecord);
        return { stdout: '', stderr: '' };
      });

      await writeBuildProvenance(devRecord, {
        homeDir,
        execute,
        randomUUID: () => 'private-input',
        removePath: async (targetPath: string) => {
          removedPaths.push(targetPath);
          rmSync(targetPath, { recursive: true, force: true });
        },
      });

      expect(execute).toHaveBeenCalledTimes(1);
      expect(removedPaths).toEqual([inputPath]);
      expect(existsSync(inputPath)).toBe(false);
    });

    it('reports an explicit bounded lockf timeout and cleans the private input', async () => {
      const homeDir = createScratchDirectory('provenance-lockf-timeout');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const inputPath = join(stateDir, '.builds.json.input-timeout-input.json');
      const timeoutError = Object.assign(new Error('lockf failed'), {
        exitCode: 75,
        stderr: 'lockf: builds.json.lock: already locked',
      });
      const execute = vi.fn(async () => {
        throw timeoutError;
      });

      await expect(
        writeBuildProvenance(devRecord, {
          homeDir,
          execute,
          lockTimeoutSeconds: 2,
          randomUUID: () => 'timeout-input',
        }),
      ).rejects.toThrow(/Timed out after 2 seconds.*build provenance lock.*already locked/is);
      expect(existsSync(inputPath)).toBe(false);
    });

    it.each([-1, 61, 1.5, Number.POSITIVE_INFINITY])(
      'rejects an unbounded lock timeout of %s before creating state',
      async (lockTimeoutSeconds) => {
        const homeDir = createScratchDirectory('provenance-invalid-timeout');
        const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');

        await expect(
          writeBuildProvenance(devRecord, { homeDir, lockTimeoutSeconds }),
        ).rejects.toThrow(/lockTimeoutSeconds.*integer between 0 and 60/i);
        expect(existsSync(stateDir)).toBe(false);
      },
    );

    it('propagates helper diagnostics and leaves malformed existing state unchanged', async () => {
      const homeDir = createScratchDirectory('provenance-helper-failure');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const statePath = join(stateDir, 'builds.json');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(statePath, '{"version":2,"channels":{}}\n', 'utf8');
      const before = readFileSync(statePath, 'utf8');

      const error = await writeBuildProvenance(devRecord, { homeDir }).then(
        () => undefined,
        (failure) => failure as Error & { stderr?: string },
      );

      expect(error?.message).toContain('write-build-provenance.mjs');
      expect(error?.message).toContain('Invalid build provenance file');
      expect(error?.stderr).toContain('Invalid build provenance file');
      expect(readFileSync(statePath, 'utf8')).toBe(before);
      expect(readdirSync(stateDir).sort()).toEqual(['builds.json', 'builds.json.lock']);
    });

    it('preserves primary helper and private-input cleanup failures together', async () => {
      const homeDir = createScratchDirectory('provenance-primary-cleanup-failure');
      const execute = vi.fn(async () => {
        throw Object.assign(new Error('helper failed'), {
          exitCode: 1,
          stderr: 'helper diagnostic',
        });
      });
      const removePath = vi.fn(async () => {
        throw new Error('input cleanup failed');
      });

      const error = await writeBuildProvenance(devRecord, {
        homeDir,
        execute,
        removePath,
        randomUUID: () => 'aggregate-input',
      }).then(
        () => undefined,
        (failure) => failure as Error,
      );

      expect(error).toBeInstanceOf(AggregateError);
      expect(error?.message).toContain('helper failed');
      expect(error?.message).toContain('helper diagnostic');
      expect(error?.message).toContain('Failed to clean private build provenance input file');
      expect(error?.message).toContain('input cleanup failed');
      expect((error as AggregateError).errors).toHaveLength(2);
      expect(removePath).toHaveBeenCalledTimes(1);
    });

    it('preserves stable and dev provenance independently with strict existing-state validation', async () => {
      const homeDir = createScratchDirectory('provenance-preservation');
      const statePath = await writeBuildProvenance(stableRecord, { homeDir });
      const secondPath = await writeBuildProvenance(devRecord, { homeDir });

      expect(secondPath).toBe(statePath);
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({
        version: 1,
        channels: {
          stable: stableRecord,
          dev: devRecord,
        },
      });
      expect(readdirSync(join(statePath, '..')).sort()).toEqual([
        'builds.json',
        'builds.json.lock',
      ]);
    });

    it.each([
      {
        name: 'unknown top-level field',
        state: { version: 1, channels: { stable: stableRecord }, futureField: true },
        errorPattern: /unknown top-level field "futureField"/i,
      },
      {
        name: 'unknown channel',
        state: { version: 1, channels: { preview: devRecord } },
        errorPattern: /unknown channel "preview"/i,
      },
      {
        name: 'stable record missing requestedRef',
        state: {
          version: 1,
          channels: {
            stable: (({ requestedRef: _requestedRef, ...record }) => record)(stableRecord),
          },
        },
        errorPattern: /stable.*requestedRef.*nonblank/i,
      },
      {
        name: 'dev record with requestedRef',
        state: {
          version: 1,
          channels: { dev: { ...devRecord, requestedRef: 'HEAD' } },
        },
        errorPattern: /dev.*requestedRef.*forbidden/i,
      },
      {
        name: 'record with unknown field',
        state: {
          version: 1,
          channels: { dev: { ...devRecord, futureField: true } },
        },
        errorPattern: /dev.*unknown field "futureField"/i,
      },
    ])('rejects existing state with an exact-key violation: $name', async ({ state, errorPattern }) => {
      const homeDir = createScratchDirectory('provenance-existing-validation');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const statePath = join(stateDir, 'builds.json');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      const before = readFileSync(statePath, 'utf8');

      await expect(writeBuildProvenance(devRecord, { homeDir })).rejects.toThrow(errorPattern);
      expect(readFileSync(statePath, 'utf8')).toBe(before);
    });

    it('preserves stable and dev records across concurrent processes', async () => {
      const homeDir = createScratchDirectory('provenance-cross-process');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const statePath = join(stateDir, 'builds.json');
      const startPath = join(homeDir, 'start');
      const stableReadyPath = join(homeDir, 'stable-ready');
      const devReadyPath = join(homeDir, 'dev-ready');

      const stableWrite = spawnProvenanceWriter(
        stableRecord,
        homeDir,
        stableReadyPath,
        startPath,
      );
      const devWrite = spawnProvenanceWriter(
        devRecord,
        homeDir,
        devReadyPath,
        startPath,
      );
      await waitForPaths([stableReadyPath, devReadyPath]);
      writeFileSync(startPath, 'start', 'utf8');
      await Promise.all([stableWrite, devWrite]);

      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({
        version: 1,
        channels: {
          stable: stableRecord,
          dev: devRecord,
        },
      });
      expect(readdirSync(stateDir).sort()).toEqual(['builds.json', 'builds.json.lock']);
    }, 15_000);

    it('releases the kernel lock after a child crash so an immediate writer succeeds', async () => {
      const homeDir = createScratchDirectory('provenance-child-crash');
      const stateDir = join(homeDir, 'Library', 'Application Support', 'Psyche Build Builder');
      const statePath = join(stateDir, 'builds.json');
      const lockPath = `${statePath}.lock`;
      const readyPath = join(homeDir, 'crash-ready');
      const startPath = join(homeDir, 'crash-start');
      mkdirSync(stateDir, { recursive: true });
      const crashScript = `
        import { existsSync } from 'node:fs';
        import { writeFile } from 'node:fs/promises';
        import { setTimeout as sleep } from 'node:timers/promises';
        const [readyPath, startPath] = process.argv.slice(1);
        await writeFile(readyPath, 'ready');
        while (!existsSync(startPath)) await sleep(1);
        process.kill(process.pid, 'SIGKILL');
      `;
      const crashingLock = spawnLockfProcess(lockPath, crashScript, [readyPath, startPath]);
      await waitForPaths([readyPath]);
      writeFileSync(startPath, 'crash', 'utf8');
      const crashResult = await crashingLock;

      expect(crashResult.code).not.toBe(0);
      await expect(writeBuildProvenance(devRecord, { homeDir })).resolves.toBe(statePath);
      expect(JSON.parse(readFileSync(statePath, 'utf8')).channels.dev).toEqual(devRecord);
      expect(existsSync(lockPath)).toBe(true);
    }, 15_000);
  });
});
