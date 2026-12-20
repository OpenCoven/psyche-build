import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { channelConfig, publishBuildChannel } from '../../scripts/build-macos-app.mjs';
import type { BundleIdentity, CommandResult } from '../../scripts/build-macos-app.mjs';
import {
  repositoryRoot,
  publishHelperPath,
  createScratchDirectory,
  createAppBundle,
  createIdentifiedAppBundle,
  readAppMarker,
  createGatedPlutilDirectory,
  spawnChannelPublisher,
  waitForPaths,
  waitForPathOrPublicationFailure,
} from './fixtures.js';

describe('macOS build channels', () => {
  describe('publishBuildChannel', () => {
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
    const devRecord = {
      channel: 'dev' as const,
      commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      dirty: true,
      builtAt: '2026-08-10T11:00:00.000Z',
      installedPath: '/Users/test/Applications/Psyche Build Dev.app',
      productName: 'Psyche Build Dev',
      bundleIdentifier: 'dev.opencoven.psyche.dev',
    };

    it('uses the exact channel lockf arguments and a private mode-0600 input file', async () => {
      const homeDir = createScratchDirectory('publish-lockf-arguments');
      const applicationsDir = join(homeDir, 'Applications');
      const stateDir = join(
        homeDir,
        'Library',
        'Application Support',
        'Psyche Build Builder',
      );
      const candidatePath = createAppBundle(
        createScratchDirectory('publish-candidate'),
        'Psyche Build Dev.app',
        'candidate',
      );
      const installedPath = join(applicationsDir, 'Psyche Build Dev.app');
      const record = { ...devRecord, installedPath };
      const inputPath = join(stateDir, '.publish-dev.input-fixed-input.json');
      const lockPath = join(applicationsDir, '.Psyche Build Dev.app.publish.lock');
      const removedPaths: string[] = [];
      const execute = vi.fn(async (
        _command: string,
        args: readonly string[],
      ): Promise<CommandResult> => {
        expect(statSync(inputPath).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(inputPath, 'utf8'))).toEqual({
          candidatePath,
          channelConfig: channelConfig('dev'),
          homeDir,
          provenance: record,
        });
        expect(args).not.toContain(JSON.stringify(record));
        expect(args).not.toContain(candidatePath);
        expect(args.every((argument) => !argument.includes(record.commitSha))).toBe(true);
        return { stdout: `${installedPath}\n`, stderr: '' };
      });

      await expect(
        publishBuildChannel(
          candidatePath,
          channelConfig('dev'),
          record,
          {
            homeDir,
            execute,
            lockTimeoutSeconds: 7,
            randomUUID: () => 'fixed-input',
            removePath: async (targetPath: string) => {
              removedPaths.push(targetPath);
              rmSync(targetPath, { recursive: true, force: true });
            },
          },
        ),
      ).resolves.toBe(installedPath);

      expect(execute).toHaveBeenCalledWith(
        '/usr/bin/lockf',
        [
          '-k',
          '-t',
          '7',
          lockPath,
          process.execPath,
          publishHelperPath,
          inputPath,
        ],
        { stage: 'publish dev app and provenance' },
      );
      expect(removedPaths).toEqual([inputPath]);
      expect(existsSync(inputPath)).toBe(false);
    });

    it('reports a bounded channel lock timeout and does not mask it with input cleanup failure', async () => {
      const homeDir = createScratchDirectory('publish-lock-timeout');
      const applicationsDir = join(homeDir, 'Applications');
      const candidatePath = createAppBundle(
        createScratchDirectory('publish-timeout-candidate'),
        'Psyche Build Dev.app',
        'candidate',
      );
      const record = {
        ...devRecord,
        installedPath: join(applicationsDir, 'Psyche Build Dev.app'),
      };
      const lockPath = join(applicationsDir, '.Psyche Build Dev.app.publish.lock');
      const timeoutError = Object.assign(new Error('lockf failed'), {
        exitCode: 75,
        stderr: `lockf: ${lockPath}: already locked`,
      });

      const error = await publishBuildChannel(
        candidatePath,
        channelConfig('dev'),
        record,
        {
          homeDir,
          execute: async () => {
            throw timeoutError;
          },
          lockTimeoutSeconds: 2,
          randomUUID: () => 'timeout-input',
          removePath: async () => {
            throw new Error('private input cleanup failed');
          },
        },
      ).then(
        () => undefined,
        (failure) => failure as Error,
      );

      expect(error).toBeInstanceOf(AggregateError);
      expect(error?.message).toMatch(
        /Timed out after 2 seconds waiting for dev app publication lock/i,
      );
      expect(error?.message).toContain(lockPath);
      expect(error?.message).toContain('already locked');
      expect(error?.message).toContain('private input cleanup failed');
      expect(error?.cause).toBeInstanceOf(Error);
      expect((error?.cause as Error).message).toMatch(
        /Timed out after 2 seconds waiting for dev app publication lock/i,
      );
    });

    it('reports helper-specific usage instead of running the normal build CLI', () => {
      const result = spawnSync(process.execPath, [publishHelperPath], {
        cwd: repositoryRoot,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(
        'publish-build-channel requires exactly one private input-file path',
      );
      expect(result.stderr).not.toContain('Build channel must be "stable" or "dev"');
    });

    it('keeps the installed app and reports it explicitly when provenance publication fails', async () => {
      const homeDir = createScratchDirectory('publish-provenance-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const stateDir = join(
        homeDir,
        'Library',
        'Application Support',
        'Psyche Build Builder',
      );
      const statePath = join(stateDir, 'builds.json');
      const candidatePath = createIdentifiedAppBundle(
        createScratchDirectory('publish-provenance-failure-candidate'),
        'Psyche Build Dev.app',
        'installed-before-provenance-failure',
        devIdentity,
      );
      const installedPath = join(applicationsDir, 'Psyche Build Dev.app');
      const record = { ...devRecord, installedPath };
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(statePath, '{"version":2,"channels":{}}\n', 'utf8');

      const error = await publishBuildChannel(
        candidatePath,
        channelConfig('dev'),
        record,
        { homeDir },
      ).then(
        () => undefined,
        (failure) => failure as Error & { stdout?: string },
      );

      expect(error?.message).toContain(
        `App installed at "${installedPath}", but build provenance publication failed`,
      );
      expect(error?.message).toContain('Invalid build provenance file');
      expect(error?.stdout).toBe('');
      expect(readAppMarker(installedPath)).toBe('installed-before-provenance-failure');
      expect(readFileSync(statePath, 'utf8')).toBe('{"version":2,"channels":{}}\n');
    }, 15_000);

    it('serializes same-channel install through provenance so the installed marker and SHA correspond', async () => {
      const homeDir = createScratchDirectory('publish-same-channel');
      const applicationsDir = join(homeDir, 'Applications');
      const statePath = join(
        homeDir,
        'Library',
        'Application Support',
        'Psyche Build Builder',
        'builds.json',
      );
      const installedPath = join(applicationsDir, 'Psyche Build Dev.app');
      const lockPath = join(applicationsDir, '.Psyche Build Dev.app.publish.lock');
      const controls = createScratchDirectory('publish-same-channel-controls');
      const binDir = createGatedPlutilDirectory(controls);
      const readyPath = join(controls, 'a-final-ready');
      const releasePath = join(controls, 'release-a');
      const bStartedPath = join(controls, 'b-started');
      const candidateA = createIdentifiedAppBundle(
        createScratchDirectory('publish-same-channel-a'),
        'Psyche Build Dev.app',
        'candidate-a',
        devIdentity,
      );
      const candidateB = createIdentifiedAppBundle(
        createScratchDirectory('publish-same-channel-b'),
        'Psyche Build Dev.app',
        'candidate-b',
        devIdentity,
      );
      const recordA = {
        ...devRecord,
        commitSha: 'a'.repeat(40),
        builtAt: '2026-08-10T11:00:00.000Z',
        installedPath,
      };
      const recordB = {
        ...devRecord,
        commitSha: 'b'.repeat(40),
        builtAt: '2026-08-10T11:00:01.000Z',
        installedPath,
      };
      const publisherA = spawnChannelPublisher(
        candidateA,
        channelConfig('dev'),
        recordA,
        homeDir,
        {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          PSYCHE_TEST_FINAL_PATH: installedPath,
          PSYCHE_TEST_READY_PATH: readyPath,
          PSYCHE_TEST_RELEASE_PATH: releasePath,
        },
      );

      await waitForPathOrPublicationFailure(readyPath, publisherA.completion);
      expect(readAppMarker(installedPath)).toBe('candidate-a');

      const publisherB = spawnChannelPublisher(
        candidateB,
        channelConfig('dev'),
        recordB,
        homeDir,
        {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          PSYCHE_TEST_PUBLISH_STARTED_PATH: bStartedPath,
        },
      );
      await waitForPaths([bStartedPath]);
      const contendingLock = spawnSync(
        '/usr/bin/lockf',
        ['-t', '0', lockPath, '/usr/bin/true'],
        { encoding: 'utf8' },
      );
      writeFileSync(releasePath, 'release', 'utf8');
      const [resultA, resultB] = await Promise.all([
        publisherA.completion,
        publisherB.completion,
      ]);

      expect(contendingLock.status).toBe(75);
      expect(resultA).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(resultB).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(readAppMarker(installedPath)).toBe('candidate-b');
      expect(JSON.parse(readFileSync(statePath, 'utf8')).channels.dev).toEqual(recordB);
    }, 15_000);

    it('prevents a failed concurrent rollback from removing another same-channel app', async () => {
      const homeDir = createScratchDirectory('publish-rollback-isolation');
      const applicationsDir = join(homeDir, 'Applications');
      const statePath = join(
        homeDir,
        'Library',
        'Application Support',
        'Psyche Build Builder',
        'builds.json',
      );
      const installedPath = join(applicationsDir, 'Psyche Build Dev.app');
      const lockPath = join(applicationsDir, '.Psyche Build Dev.app.publish.lock');
      const controls = createScratchDirectory('publish-rollback-controls');
      const binDir = createGatedPlutilDirectory(controls);
      const readyPath = join(controls, 'failing-final-ready');
      const releasePath = join(controls, 'release-failing');
      const succeedingStartedPath = join(controls, 'succeeding-started');
      const failingCandidate = createIdentifiedAppBundle(
        createScratchDirectory('publish-rollback-failing'),
        'Psyche Build Dev.app',
        'failing-candidate',
        devIdentity,
      );
      const succeedingCandidate = createIdentifiedAppBundle(
        createScratchDirectory('publish-rollback-succeeding'),
        'Psyche Build Dev.app',
        'succeeding-candidate',
        devIdentity,
      );
      const failingRecord = {
        ...devRecord,
        commitSha: 'c'.repeat(40),
        builtAt: '2026-08-10T11:00:02.000Z',
        installedPath,
      };
      const succeedingRecord = {
        ...devRecord,
        commitSha: 'd'.repeat(40),
        builtAt: '2026-08-10T11:00:03.000Z',
        installedPath,
      };
      const failingPublisher = spawnChannelPublisher(
        failingCandidate,
        channelConfig('dev'),
        failingRecord,
        homeDir,
        {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          PSYCHE_TEST_FINAL_PATH: installedPath,
          PSYCHE_TEST_READY_PATH: readyPath,
          PSYCHE_TEST_RELEASE_PATH: releasePath,
          PSYCHE_TEST_FAIL_FINAL_IDENTITY: '1',
        },
      );

      await waitForPathOrPublicationFailure(readyPath, failingPublisher.completion);
      const succeedingPublisher = spawnChannelPublisher(
        succeedingCandidate,
        channelConfig('dev'),
        succeedingRecord,
        homeDir,
        {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          PSYCHE_TEST_PUBLISH_STARTED_PATH: succeedingStartedPath,
        },
      );
      await waitForPaths([succeedingStartedPath]);
      const contendingLock = spawnSync(
        '/usr/bin/lockf',
        ['-t', '0', lockPath, '/usr/bin/true'],
        { encoding: 'utf8' },
      );
      writeFileSync(releasePath, 'release', 'utf8');
      const [failingResult, succeedingResult] = await Promise.all([
        failingPublisher.completion,
        succeedingPublisher.completion,
      ]);

      expect(contendingLock.status).toBe(75);
      expect(failingResult.code).toBe(1);
      expect(failingResult.stderr).toContain('Bundle identity mismatch');
      expect(succeedingResult).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(readAppMarker(installedPath)).toBe('succeeding-candidate');
      expect(JSON.parse(readFileSync(statePath, 'utf8')).channels.dev).toEqual(
        succeedingRecord,
      );
    }, 15_000);

    it('lets stable and dev publication locks proceed independently and preserves both records', async () => {
      const homeDir = createScratchDirectory('publish-distinct-channels');
      const applicationsDir = join(homeDir, 'Applications');
      const statePath = join(
        homeDir,
        'Library',
        'Application Support',
        'Psyche Build Builder',
        'builds.json',
      );
      const stableInstalledPath = join(applicationsDir, 'Psyche Build.app');
      const devInstalledPath = join(applicationsDir, 'Psyche Build Dev.app');
      const controls = createScratchDirectory('publish-distinct-controls');
      const binDir = createGatedPlutilDirectory(controls);
      const stableReadyPath = join(controls, 'stable-final-ready');
      const stableReleasePath = join(controls, 'release-stable');
      const stableCandidate = createIdentifiedAppBundle(
        createScratchDirectory('publish-distinct-stable'),
        'Psyche Build.app',
        'stable-candidate',
        stableIdentity,
      );
      const devCandidate = createIdentifiedAppBundle(
        createScratchDirectory('publish-distinct-dev'),
        'Psyche Build Dev.app',
        'dev-candidate',
        devIdentity,
      );
      const stableRecord = {
        channel: 'stable' as const,
        commitSha: 'e'.repeat(40),
        requestedRef: 'release/v1',
        dirty: false,
        builtAt: '2026-08-10T11:00:04.000Z',
        installedPath: stableInstalledPath,
        productName: 'Psyche Build',
        bundleIdentifier: 'dev.opencoven.psyche',
      };
      const distinctDevRecord = {
        ...devRecord,
        commitSha: 'f'.repeat(40),
        builtAt: '2026-08-10T11:00:05.000Z',
        installedPath: devInstalledPath,
      };
      const stablePublisher = spawnChannelPublisher(
        stableCandidate,
        channelConfig('stable'),
        stableRecord,
        homeDir,
        {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          PSYCHE_TEST_FINAL_PATH: stableInstalledPath,
          PSYCHE_TEST_READY_PATH: stableReadyPath,
          PSYCHE_TEST_RELEASE_PATH: stableReleasePath,
        },
      );

      await waitForPathOrPublicationFailure(
        stableReadyPath,
        stablePublisher.completion,
      );
      const devPublisher = spawnChannelPublisher(
        devCandidate,
        channelConfig('dev'),
        distinctDevRecord,
        homeDir,
        { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      );
      const devBeforeStableRelease = await Promise.race([
        devPublisher.completion.then((result) => ({ result, timedOut: false })),
        new Promise<{ result?: never; timedOut: true }>((resolveTimeout) => {
          setTimeout(() => resolveTimeout({ timedOut: true }), 3_000);
        }),
      ]);
      writeFileSync(stableReleasePath, 'release', 'utf8');
      const [stableResult, devResult] = await Promise.all([
        stablePublisher.completion,
        devPublisher.completion,
      ]);

      expect(devBeforeStableRelease.timedOut).toBe(false);
      expect(stableResult).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(devResult).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(readAppMarker(stableInstalledPath)).toBe('stable-candidate');
      expect(readAppMarker(devInstalledPath)).toBe('dev-candidate');
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({
        version: 1,
        channels: {
          dev: distinctDevRecord,
          stable: stableRecord,
        },
      });
    }, 15_000);
  });
});
