import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, vi } from 'vitest';
import { channelConfig } from '../../scripts/build-macos-app.mjs';
import type { BuildProvenance, BundleIdentity, TauriConfigOverlay } from '../../scripts/build-macos-app.mjs';

export const repositoryRoot = process.cwd();
export const scriptPath = join(repositoryRoot, 'scripts/build-macos-app.mjs');
export const devBuildHelperPath = join(repositoryRoot, 'scripts/build-dev-app.mjs');
export const publishHelperPath = join(repositoryRoot, 'scripts/publish-build-channel.mjs');
export const provenanceHelperPath = join(repositoryRoot, 'scripts/write-build-provenance.mjs');
export const tauriRelativeCwd = 'native/desktop/psyche-build-tauri';
export const tauriDirectory = join(repositoryRoot, tauriRelativeCwd);
export const manifestPath = 'native/desktop/psyche-build-tauri/src-tauri/Cargo.toml';
export const devConfigPath = resolve(repositoryRoot, 'native/desktop/psyche-build-tauri/dev.tauri.generated.json');
const scratchRoot = join(repositoryRoot, '.agent-test-artifacts', 'macos-build-channels');
const devSourcePathspecs = [
  ':(top,glob)**',
  ':(top,glob,exclude)**/target/**',
  ':(top,glob,exclude)**/node_modules/**',
  ':(top,glob,exclude)native/desktop/psyche-build-tauri/web/*.bundle.js',
];

export const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

type TauriWindow = {
  label?: string;
  title: string;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  transparent: boolean;
};

type TauriConfig = {
  productName: string;
  identifier: string;
  build: Record<string, unknown>;
  bundle: Record<string, unknown>;
  app: {
    security: Record<string, unknown>;
    windows: TauriWindow[];
  };
};

export const baseTauriConfig = JSON.parse(
  readFileSync(
    join(
      repositoryRoot,
      'native/desktop/psyche-build-tauri/src-tauri/tauri.conf.json',
    ),
    'utf8',
  ),
) as TauriConfig;
export const macosTauriOverlay = JSON.parse(
  readFileSync(
    join(
      repositoryRoot,
      'native/desktop/psyche-build-tauri/src-tauri/tauri.macos.conf.json',
    ),
    'utf8',
  ),
) as TauriConfigOverlay;

const scratchId = randomUUID();
let scratchSequence = 0;
const scratchDirs: string[] = [];

export const tick = () => new Promise<void>((resolveTick) => setImmediate(resolveTick));

export function createBundleDirectory(relativePaths: string[]): string {
  const bundleDir = join(scratchRoot, `${scratchId}-${scratchSequence++}`);
  scratchDirs.push(bundleDir);

  for (const relativePath of relativePaths) {
    mkdirSync(join(bundleDir, relativePath), { recursive: true });
  }

  return bundleDir;
}

export function createScratchDirectory(label: string): string {
  const dir = join(scratchRoot, `${scratchId}-${scratchSequence++}-${label}`);
  scratchDirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function createAppBundle(root: string, relativePath: string, marker: string): string {
  const appPath = join(root, relativePath);
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(appPath, 'Contents', 'marker.txt'), marker, 'utf8');
  return appPath;
}

export function createIdentifiedAppBundle(
  root: string,
  relativePath: string,
  marker: string,
  identity: BundleIdentity,
): string {
  const appPath = createAppBundle(root, relativePath, marker);
  writeFileSync(
    join(appPath, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${identity.name}</string>
  <key>CFBundleIdentifier</key>
  <string>${identity.identifier}</string>
  <key>CFBundleExecutable</key>
  <string>${identity.executable}</string>
</dict>
</plist>
`,
    'utf8',
  );
  writeFileSync(join(appPath, 'Contents', 'MacOS', identity.executable), '', {
    mode: 0o755,
  });
  return appPath;
}

export function readAppMarker(appPath: string): string {
  return readFileSync(join(appPath, 'Contents', 'marker.txt'), 'utf8');
}

export function copyBundle(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true });
}

export function createGatedPlutilDirectory(root: string): string {
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, 'plutil'),
    `#!/bin/sh
if [ -n "$PSYCHE_TEST_PLUTIL_STARTED_PATH" ]; then
  printf started > "$PSYCHE_TEST_PLUTIL_STARTED_PATH"
fi
info_path=
for argument in "$@"; do
  info_path="$argument"
done
if [ "$2" = "CFBundleName" ] &&
   [ -n "$PSYCHE_TEST_FINAL_PATH" ] &&
   [ "$(dirname "$(dirname "$info_path")")" = "$PSYCHE_TEST_FINAL_PATH" ]; then
  printf ready > "$PSYCHE_TEST_READY_PATH"
  while [ ! -e "$PSYCHE_TEST_RELEASE_PATH" ]; do
    sleep 0.05
  done
  if [ "$PSYCHE_TEST_FAIL_FINAL_IDENTITY" = "1" ]; then
    printf "Wrong Product"
    exit 0
  fi
fi
exec /usr/bin/plutil "$@"
`,
    { encoding: 'utf8', mode: 0o755 },
  );
  return binDir;
}

type PublicationProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export function spawnChannelPublisher(
  candidatePath: string,
  requestedChannelConfig: ReturnType<typeof channelConfig>,
  provenance: BuildProvenance,
  homeDir: string,
  env: NodeJS.ProcessEnv = {},
): {
  completion: Promise<PublicationProcessResult>;
} {
  const childScript = `
    import { writeFile } from 'node:fs/promises';

    const input = JSON.parse(process.env.PSYCHE_PUBLICATION_DRIVER_INPUT);
    if (input.startedPath) {
      await writeFile(input.startedPath, 'started');
    }
    try {
      const { publishBuildChannel } = await import(input.moduleUrl);
      const installedPath = await publishBuildChannel(
        input.candidatePath,
        input.channelConfig,
        input.provenance,
        {
          homeDir: input.homeDir,
          lockTimeoutSeconds: 5,
        },
      );
      process.stdout.write(installedPath + '\\n');
    } catch (error) {
      process.stderr.write(
        (error instanceof Error ? error.stack ?? error.message : String(error)) + '\\n',
      );
      process.exitCode = 1;
    }
  `;
  const child = spawnChild(
    process.execPath,
    ['--input-type=module', '--eval', childScript],
    {
      env: {
        ...process.env,
        ...env,
        PSYCHE_PUBLICATION_DRIVER_INPUT: JSON.stringify({
          moduleUrl: pathToFileURL(scriptPath).href,
          candidatePath,
          channelConfig: requestedChannelConfig,
          provenance,
          homeDir,
          startedPath: env.PSYCHE_TEST_PUBLISH_STARTED_PATH,
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const completion = new Promise<PublicationProcessResult>((resolveChild, rejectChild) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectChild);
    child.on('close', (code, signal) => {
      resolveChild({ code, signal, stdout, stderr });
    });
  });

  return { completion };
}

type DevSnapshotProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export function spawnDevSnapshotBuilder(
  sourceRoot: string,
  tempRoot: string,
  devConfigPath: string,
  env: NodeJS.ProcessEnv,
): {
  completion: Promise<DevSnapshotProcessResult>;
} {
  const childScript = `
    import { writeFile } from 'node:fs/promises';

    const input = JSON.parse(process.env.PSYCHE_DEV_SNAPSHOT_DRIVER_INPUT);
    if (input.startedPath) {
      await writeFile(input.startedPath, 'started');
    }
    try {
      const { buildDevAppSnapshot } = await import(input.moduleUrl);
      const result = await buildDevAppSnapshot(
        {
          sourceRoot: input.sourceRoot,
          tempRoot: input.tempRoot,
          devConfigPath: input.devConfigPath,
        },
        { lockTimeoutSeconds: 5 },
      );
      process.stdout.write(JSON.stringify(result) + '\\n');
    } catch (error) {
      process.stderr.write(
        (error instanceof Error ? error.stack ?? error.message : String(error)) + '\\n',
      );
      process.exitCode = 1;
    }
  `;
  const child = spawnChild(
    process.execPath,
    ['--input-type=module', '--eval', childScript],
    {
      env: {
        ...process.env,
        ...env,
        PSYCHE_DEV_SNAPSHOT_DRIVER_INPUT: JSON.stringify({
          moduleUrl: pathToFileURL(scriptPath).href,
          sourceRoot,
          tempRoot,
          devConfigPath,
          startedPath: env.PSYCHE_TEST_DEV_DRIVER_STARTED_PATH,
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const completion = new Promise<DevSnapshotProcessResult>((resolveChild, rejectChild) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectChild);
    child.on('close', (code, signal) => {
      resolveChild({ code, signal, stdout, stderr });
    });
  });

  return { completion };
}

export function spawnProvenanceWriter(
  record: BuildProvenance,
  homeDir: string,
  readyPath: string,
  startPath: string,
): Promise<void> {
  const childScript = `
    import { existsSync } from 'node:fs';
    import { writeFile } from 'node:fs/promises';
    import { setTimeout as sleep } from 'node:timers/promises';

    const { moduleUrl, recordJson, homeDir, readyPath, startPath } = JSON.parse(
      process.env.PSYCHE_PROVENANCE_WRITER_INPUT,
    );
    await writeFile(readyPath, 'ready');
    while (!existsSync(startPath)) {
      await sleep(1);
    }
    const { writeBuildProvenance } = await import(moduleUrl);
    await writeBuildProvenance(JSON.parse(recordJson), {
      homeDir,
      lockTimeoutSeconds: 5,
    });
  `;
  const child = spawnChild(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      childScript,
    ],
    {
      env: {
        ...process.env,
        PSYCHE_PROVENANCE_WRITER_INPUT: JSON.stringify({
          moduleUrl: pathToFileURL(scriptPath).href,
          recordJson: JSON.stringify(record),
          homeDir,
          readyPath,
          startPath,
        }),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );

  return new Promise<void>((resolveChild, rejectChild) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectChild);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolveChild();
        return;
      }
      rejectChild(
        new Error(
          `provenance child exited with code ${String(code)} signal ${String(signal)}: ${stderr}`,
        ),
      );
    });
  });
}

export function spawnLockfProcess(
  lockPath: string,
  childScript: string,
  childArgs: string[],
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  const child = spawnChild(
    '/usr/bin/lockf',
    [
      '-k',
      '-t',
      '5',
      lockPath,
      process.execPath,
      '--input-type=module',
      '--eval',
      childScript,
      ...childArgs,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  return new Promise((resolveChild, rejectChild) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectChild);
    child.on('close', (code, signal) => {
      resolveChild({ code, signal, stderr });
    });
  });
}

export async function waitForPaths(paths: readonly string[]): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (paths.every((candidate) => existsSync(candidate))) {
      return;
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(`Timed out waiting for paths: ${paths.join(', ')}`);
}

/**
 * Reads a child PID that another process is still writing. An empty or partial
 * file parses as 0 or NaN, and `process.kill(0, …)` signals this whole process
 * group, which would take down the test runner and the shell that started it.
 */
export async function readPositivePid(pidPath: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    // Accept only a complete, newline-terminated decimal record: a partial
    // write such as "12" of "12345" must never be signalled.
    const record = /^([1-9][0-9]*)\n$/.exec(readFileSync(pidPath, 'utf8'));
    if (record) {
      return Number(record[1]);
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(`Timed out waiting for a valid PID in ${pidPath}`);
}

export function assertSignalablePid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`refusing to signal non-positive pid ${pid}`);
  }
}

export function processIsAlive(pid: number): boolean {
  assertSignalablePid(pid);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

export async function waitForProcessToStop(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!processIsAlive(pid)) {
      return;
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 5));
  }
  throw new Error(`Timed out waiting for process ${pid} to stop`);
}

export async function waitForPathOrPublicationFailure(
  readyPath: string,
  completion: Promise<PublicationProcessResult>,
): Promise<void> {
  await Promise.race([
    waitForPaths([readyPath]),
    completion.then((result) => {
      throw new Error(
        `Publication exited before "${readyPath}" was created: ` +
          `${JSON.stringify(result)}`,
      );
    }),
  ]);
}

export function runGit(repository: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: repository,
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed with status ${String(result.status)}\n${result.stderr}`,
    );
  }

  return result.stdout;
}

export function createSleepController() {
  const pending: Array<{ ms: number; resolve: () => void }> = [];
  const sleep = vi.fn((ms: number) => new Promise<void>((resolveSleep) => {
    pending.push({ ms, resolve: resolveSleep });
  }));

  return {
    sleep,
    pending,
    async resolveNext(expectedMs: number) {
      const next = pending.shift();
      expect(next?.ms).toBe(expectedMs);
      next?.resolve();
      await tick();
    },
  };
}

type FakeChildProcess = ChildProcess &
  EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ChildProcess['kill'];
  };

export function createFakeChildProcess(
  onKill?: (signal: NodeJS.Signals | number | undefined) => void,
): {
  child: FakeChildProcess;
  writeStdout: (value: string) => void;
  writeStderr: (value: string) => void;
  close: (code?: number | null, signal?: NodeJS.Signals | null) => void;
  fail: (error: Error) => void;
} {
  const child = new EventEmitter() as FakeChildProcess;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn((signal?: NodeJS.Signals | number) => {
    onKill?.(signal);
    return true;
  }) as ChildProcess['kill'];

  return {
    child,
    writeStdout(value: string) {
      child.stdout.write(value);
    },
    writeStderr(value: string) {
      child.stderr.write(value);
    },
    close(code: number | null = 0, signal: NodeJS.Signals | null = null) {
      child.emit('close', code, signal);
    },
    fail(error: Error) {
      child.emit('error', error);
    },
  };
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
