import { readdirSync, rmSync } from 'node:fs';
import { rename as renameAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { channelConfig, installBundleTransactional } from '../../scripts/build-macos-app.mjs';
import {
  createScratchDirectory,
  createAppBundle,
  readAppMarker,
  copyBundle,
} from './fixtures.js';

describe('macOS build channels', () => {
  describe('installBundleTransactional', () => {
    it('replaces the dev app while leaving the stable app untouched', async () => {
      const homeDir = createScratchDirectory('install-dev-replacement');
      const applicationsDir = join(homeDir, 'Applications');
      const stablePath = createAppBundle(applicationsDir, 'Psyche Build.app', 'stable-known-good');
      const existingDevPath = createAppBundle(applicationsDir, 'Psyche Build Dev.app', 'dev-known-good');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-dev'),
        'Psyche Build Dev.app',
        'dev-candidate',
      );
      const validateInstalledBundle = vi.fn(async (appPath: string) => {
        expect(readAppMarker(appPath)).toContain('dev');
      });

      const installedPath = await installBundleTransactional(candidatePath, channelConfig('dev'), {
        homeDir,
        copyBundle,
        validateInstalledBundle,
        randomUUID: () => 'dev-replacement',
      });

      expect(installedPath).toBe(existingDevPath);
      expect(readAppMarker(stablePath)).toBe('stable-known-good');
      expect(readAppMarker(existingDevPath)).toBe('dev-candidate');
      expect(validateInstalledBundle).toHaveBeenCalledTimes(2);
      expect(readdirSync(applicationsDir).sort()).toEqual([
        'Psyche Build Dev.app',
        'Psyche Build.app',
      ]);
    });

    it('installs the first app when no prior channel bundle exists', async () => {
      const homeDir = createScratchDirectory('install-first-app');
      const applicationsDir = join(homeDir, 'Applications');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-first-install'),
        'Psyche Build.app',
        'stable-first-install',
      );
      const validateInstalledBundle = vi.fn(async (appPath: string) => {
        expect(readAppMarker(appPath)).toBe('stable-first-install');
      });

      const installedPath = await installBundleTransactional(candidatePath, channelConfig('stable'), {
        homeDir,
        copyBundle,
        validateInstalledBundle,
        randomUUID: () => 'first-install',
      });

      expect(installedPath).toBe(join(applicationsDir, 'Psyche Build.app'));
      expect(readAppMarker(installedPath)).toBe('stable-first-install');
      expect(validateInstalledBundle).toHaveBeenCalledTimes(2);
      expect(readdirSync(applicationsDir)).toEqual(['Psyche Build.app']);
    });

    it('restores the known-good app when the final rename fails', async () => {
      const homeDir = createScratchDirectory('install-final-rename-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const finalPath = createAppBundle(applicationsDir, 'Psyche Build Dev.app', 'known-good');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-final-rename-failure'),
        'Psyche Build Dev.app',
        'replacement',
      );
      let renameCallCount = 0;

      await expect(
        installBundleTransactional(candidatePath, channelConfig('dev'), {
          homeDir,
          copyBundle,
          validateInstalledBundle: async () => {},
          randomUUID: () => 'rename-failure',
          renamePath: async (from: string, to: string) => {
            renameCallCount += 1;
            if (renameCallCount === 2) {
              throw new Error(`rename failed for ${from} -> ${to}`);
            }
            await renameAsync(from, to);
          },
        }),
      ).rejects.toThrow(/rename failed/i);

      expect(readAppMarker(finalPath)).toBe('known-good');
      expect(readdirSync(applicationsDir)).toEqual(['Psyche Build Dev.app']);
    });

    it('removes the failed candidate and restores the known-good app when final validation fails', async () => {
      const homeDir = createScratchDirectory('install-final-validation-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const finalPath = createAppBundle(applicationsDir, 'Psyche Build.app', 'known-good');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-final-validation-failure'),
        'Psyche Build.app',
        'replacement',
      );

      await expect(
        installBundleTransactional(candidatePath, channelConfig('stable'), {
          homeDir,
          copyBundle,
          randomUUID: () => 'validation-failure',
          validateInstalledBundle: async (appPath: string) => {
            if (appPath === finalPath) {
              throw new Error('final validation failed');
            }
          },
        }),
      ).rejects.toThrow(/final validation failed/);

      expect(readAppMarker(finalPath)).toBe('known-good');
      expect(readdirSync(applicationsDir)).toEqual(['Psyche Build.app']);
    });

    it('removes the invalid first install when final validation fails after the staging rename', async () => {
      const homeDir = createScratchDirectory('install-first-final-validation-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const finalPath = join(applicationsDir, 'Psyche Build.app');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-first-final-validation-failure'),
        'Psyche Build.app',
        'replacement',
      );

      await expect(
        installBundleTransactional(candidatePath, channelConfig('stable'), {
          homeDir,
          copyBundle,
          randomUUID: () => 'first-validation-failure',
          validateInstalledBundle: async (appPath: string) => {
            if (appPath === finalPath) {
              throw new Error('final validation failed');
            }
          },
        }),
      ).rejects.toThrow(/final validation failed/);

      expect(readdirSync(applicationsDir)).toEqual([]);
    });

    it('fails with an explicit error when the validator callback is missing', async () => {
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-missing-validator'),
        'Psyche Build Dev.app',
        'replacement',
      );
      const installWithoutValidator = installBundleTransactional as unknown as (
        candidate: string,
        requestedChannelConfig: ReturnType<typeof channelConfig>,
        overrides?: unknown,
      ) => Promise<string>;

      await expect(installWithoutValidator(candidatePath, channelConfig('dev'))).rejects.toThrow(
        'installBundleTransactional requires a validateInstalledBundle callback',
      );
      await expect(
        installWithoutValidator(candidatePath, channelConfig('dev'), {}),
      ).rejects.toThrow('installBundleTransactional requires a validateInstalledBundle callback');
    });

    it('reports both the installation failure and rollback failure explicitly', async () => {
      const homeDir = createScratchDirectory('install-rollback-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const finalPath = createAppBundle(applicationsDir, 'Psyche Build Dev.app', 'known-good');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-rollback-failure'),
        'Psyche Build Dev.app',
        'replacement',
      );
      let renameCallCount = 0;

      const install = installBundleTransactional(candidatePath, channelConfig('dev'), {
        homeDir,
        copyBundle,
        randomUUID: () => 'rollback-failure',
        validateInstalledBundle: async (appPath: string) => {
          if (appPath === finalPath) {
            throw new Error('final validation failed');
          }
        },
        renamePath: async (from: string, to: string) => {
          renameCallCount += 1;
          if (renameCallCount === 3) {
            throw new Error(`rollback restore failed for ${from} -> ${to}`);
          }
          await renameAsync(from, to);
        },
      });

      await expect(install).rejects.toThrow(/final validation failed/);
      await expect(install).rejects.toThrow(/rollback restore failed/);
    });

    it('preserves the main failure when staging cleanup also fails', async () => {
      const homeDir = createScratchDirectory('install-main-and-cleanup-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const finalPath = createAppBundle(applicationsDir, 'Psyche Build.app', 'known-good');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-main-and-cleanup-failure'),
        'Psyche Build.app',
        'replacement',
      );
      const stagingRoot = join(
        applicationsDir,
        '.install-Psyche Build.app.cleanup-failure.staging',
      );
      const cleanupError = new Error(`staging cleanup failed for ${stagingRoot}`);

      const installError = await installBundleTransactional(candidatePath, channelConfig('stable'), {
        homeDir,
        copyBundle,
        randomUUID: () => 'cleanup-failure',
        validateInstalledBundle: async (appPath: string) => {
          if (appPath === finalPath) {
            throw new Error('final validation failed');
          }
        },
        removePath: async (targetPath: string) => {
          if (targetPath === stagingRoot) {
            throw cleanupError;
          }
          rmSync(targetPath, { recursive: true, force: true });
        },
      }).then(
        () => undefined,
        (error) => error as Error & { cause?: unknown; errors?: unknown[] },
      );

      expect(installError).toBeDefined();
      expect(installError?.message).toMatch(/^final validation failed/);
      expect(installError?.message).toMatch(/staging cleanup failed/i);
      expect(readAppMarker(finalPath)).toBe('known-good');

      if (!installError) {
        throw new Error('expected install to fail');
      }

      if (installError instanceof AggregateError) {
        expect(installError.errors).toHaveLength(2);
        expect((installError.errors[0] as Error).message).toBe('final validation failed');
        expect((installError.errors[1] as Error).message).toBe(cleanupError.message);
      }

      if (installError.cause instanceof Error) {
        expect(installError.cause.message).toBe('final validation failed');
      }
    });

    it('fails the install when staging cleanup fails after a successful install', async () => {
      const homeDir = createScratchDirectory('install-success-and-cleanup-failure');
      const applicationsDir = join(homeDir, 'Applications');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-success-and-cleanup-failure'),
        'Psyche Build Dev.app',
        'replacement',
      );
      const finalPath = join(applicationsDir, 'Psyche Build Dev.app');
      const stagingRoot = join(
        applicationsDir,
        '.install-Psyche Build Dev.app.cleanup-after-success.staging',
      );

      await expect(
        installBundleTransactional(candidatePath, channelConfig('dev'), {
          homeDir,
          copyBundle,
          randomUUID: () => 'cleanup-after-success',
          validateInstalledBundle: async () => {},
          removePath: async (targetPath: string) => {
            if (targetPath === stagingRoot) {
              throw new Error(`staging cleanup failed for ${stagingRoot}`);
            }
            rmSync(targetPath, { recursive: true, force: true });
          },
        }),
      ).rejects.toThrow(/staging cleanup failed/i);

      expect(readAppMarker(finalPath)).toBe('replacement');
    });

    it('cleans up staging paths after a successful install', async () => {
      const homeDir = createScratchDirectory('install-staging-cleanup');
      const applicationsDir = join(homeDir, 'Applications');
      const candidatePath = createAppBundle(
        createScratchDirectory('candidate-staging-cleanup'),
        'Psyche Build Dev.app',
        'cleanup-target',
      );

      await installBundleTransactional(candidatePath, channelConfig('dev'), {
        homeDir,
        copyBundle,
        validateInstalledBundle: async () => {},
        randomUUID: () => 'cleanup',
      });

      expect(readdirSync(applicationsDir)).toEqual(['Psyche Build Dev.app']);
    });
  });
});
