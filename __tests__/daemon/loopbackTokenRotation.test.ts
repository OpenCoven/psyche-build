import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, constants, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile,
} from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  Connection,
  parseDaemonArgs,
  ROTATE_SETTLE_MS,
  runDaemon,
  serveLoopbackConnections,
  TOKEN_SWEEP_MS,
  type ConnectionDeps,
} from '../../src/daemon/index.js';
import { verifyLoopbackClient } from '../../src/daemon/loopbackOrigin.js';
import { PaneOutputFanout } from '../../src/daemon/paneOutputFanout.js';
import {
  DAEMON_TOKEN_INVALID_MESSAGE,
  DAEMON_TOKEN_LINK_MESSAGE,
  DAEMON_TOKEN_ROTATE_NOT_A_FILE_MESSAGE,
  DAEMON_TOKEN_TOO_LARGE_MESSAGE,
  DaemonTokenFile,
  readOrCreateToken,
  rotateToken,
  tokenDigest,
} from '../../src/daemon/token.js';
import { TmuxControl } from '../../src/services/tmuxControl.js';

/**
 * Replacing the loopback daemon's token, and what a running daemon does when
 * the token file changes under it.
 *
 * The listener is a real WebSocket server on 127.0.0.1, wired with the same
 * function the daemon uses. Tokens are synthetic and live in a temporary
 * configuration directory that is made once for this file and emptied before
 * each test.
 */

const posix = process.platform !== 'win32';
const notRoot = process.getuid?.() !== 0;
const HEX_TOKEN = /^[0-9a-f]{64}$/;
/**
 * `panes.attach` asks the real tmux for the pane's contents. The id is one no
 * server will have, so a developer's own session is never read.
 */
const PANE = '%918273645546';

/** Faults a test can put in the way of the token module's file calls. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => void),
  open: null as null | ((file: string, flags: unknown) => void),
  /** Runs before each read through a handle that `open` returned, named as `flush` names it. */
  read: null as null | ((what: string) => void),
  /** Synchronous reads of a file's content, which is how the running daemon reads the token. */
  syncReads: 0,
  /** Runs once, straight after the next synchronous read has its bytes. */
  afterSyncRead: null as null | (() => void),
  /** The most bytes one synchronous read returns, as a file system may give fewer than asked. */
  maxSyncRead: null as null | number,
  /** Flushes and renames, in the order they happened. */
  events: [] as string[],
  flush: null as null | ((what: string) => void),
}));

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'psyche-daemon-rotate-'));
});

vi.mock('../../src/control/credentialPaths.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/control/credentialPaths.js')>(),
  psycheUserConfigDirectory: () => `${home}/.config/psyche`,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const patched = {
    ...actual,
    readSync: (...args: unknown[]) => {
      faults.syncReads += 1;
      if (faults.maxSyncRead !== null) args[3] = Math.min(args[3] as number, faults.maxSyncRead);
      const length = (actual.readSync as (...a: unknown[]) => number)(...args);
      const then = faults.afterSyncRead;
      faults.afterSyncRead = null;
      then?.();
      return length;
    },
  };
  return { ...patched, default: patched };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const patched = {
    ...actual,
    rename: async (from: string, to: string) => {
      faults.rename?.(from, to);
      await actual.rename(from, to);
      faults.events.push('rename');
    },
    open: async (file: string, flags?: unknown, mode?: unknown) => {
      faults.open?.(file, flags);
      const handle = await actual.open(file, flags as never, mode as never);
      const what = file === `${home}/.config/psyche` ? 'directory' : file.endsWith('.tmp') ? 'new token' : 'something else';
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        faults.flush?.(what);
        await sync();
        faults.events.push(`flush ${what}`);
      };
      const read = handle.read.bind(handle) as (...args: unknown[]) => unknown;
      handle.read = (async (...args: unknown[]) => {
        faults.read?.(what);
        return read(...args);
      }) as typeof handle.read;
      return handle;
    },
  };
  return { ...patched, default: patched };
});

const tokenDirectory = path.join(home, '.config', 'psyche');
const tokenFile = path.join(tokenDirectory, 'token');

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: synthetic failure, ${tokenFile}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

async function writeToken(token: string): Promise<void> {
  await mkdir(tokenDirectory, { recursive: true, mode: 0o700 });
  const temporary = `${tokenFile}.test.tmp`;
  await writeFile(temporary, token + '\n', { mode: 0o600 });
  await rename(temporary, tokenFile);
}

async function leftBehind(): Promise<string[]> {
  return (await readdir(tokenDirectory).catch(() => [] as string[])).filter((name) => name !== 'token');
}

beforeEach(async () => {
  faults.rename = null;
  faults.open = null;
  faults.read = null;
  faults.afterSyncRead = null;
  faults.maxSyncRead = null;
  faults.flush = null;
  faults.events = [];
  await chmod(tokenDirectory, 0o700).catch(() => undefined);
  await rm(tokenDirectory, { recursive: true, force: true });
});

/** The rotate command's look at the old file: the only time it opens the token itself. */
function atTheLookAtTheOldFile(swap: () => void): void {
  faults.open = (file, flags) => {
    if (file !== tokenFile || typeof flags !== 'number') return;
    faults.open = null;
    swap();
  };
}

afterAll(async () => {
  await chmod(tokenDirectory, 0o700).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
});

describe.skipIf(!posix)('rotating the loopback daemon token', () => {
  it('replaces a valid token with a new one', async () => {
    const before = await readOrCreateToken();

    const rotated = await rotateToken();

    expect(rotated).toMatch(HEX_TOKEN);
    expect(rotated).not.toBe(before);
    expect(await readFile(tokenFile, 'utf8')).toBe(rotated + '\n');
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect(await leftBehind()).toEqual([]);
    expect(await readOrCreateToken()).toBe(rotated);
  });

  it('creates the token, and its directory, when there is none', async () => {
    const rotated = await rotateToken();

    expect(rotated).toMatch(HEX_TOKEN);
    expect(await readFile(tokenFile, 'utf8')).toBe(rotated + '\n');
    expect((await stat(tokenDirectory)).mode & 0o777).toBe(0o700);
    expect(await leftBehind()).toEqual([]);
  });

  it.each([
    ['too short', 'short-token\n'],
    ['blank', '   \n\n'],
    ['empty', ''],
  ])('replaces a %s token file, which starting the daemon leaves alone', async (_label, contents) => {
    await mkdir(tokenDirectory, { recursive: true });
    await writeFile(tokenFile, contents, { mode: 0o600 });
    await expect(readOrCreateToken()).rejects.toThrow(DAEMON_TOKEN_INVALID_MESSAGE);

    const rotated = await rotateToken();

    expect(rotated).toMatch(HEX_TOKEN);
    expect(await readOrCreateToken()).toBe(rotated);
    expect(await leftBehind()).toEqual([]);
  });

  it('replaces a token file far larger than a token, which starting the daemon refuses', async () => {
    await mkdir(tokenDirectory, { recursive: true });
    const padded = 'd'.repeat(64) + '\n'.repeat(5000);
    await writeFile(tokenFile, padded, { mode: 0o600 });
    await expect(readOrCreateToken()).rejects.toThrow(DAEMON_TOKEN_TOO_LARGE_MESSAGE);
    expect(DAEMON_TOKEN_TOO_LARGE_MESSAGE).not.toContain(home);
    expect(await readFile(tokenFile, 'utf8')).toBe(padded);
    // What a daemon would not start with, a running daemon does not accept either.
    expect(new DaemonTokenFile().currentDigest()).toBeNull();

    const rotated = await rotateToken();

    expect(await readOrCreateToken()).toBe(rotated);
  });

  it.skipIf(!notRoot)('leaves a token file it cannot read as it is', async () => {
    const before = await readOrCreateToken();
    await chmod(tokenFile, 0o000);

    const failure = await rotateToken().catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Could not rotate the daemon token (EACCES)');
    await chmod(tokenFile, 0o600);
    expect(await readFile(tokenFile, 'utf8')).toBe(before + '\n');
    expect(await leftBehind()).toEqual([]);
  });

  it('leaves a token file that opens but cannot be read as it is', async () => {
    // Being allowed to open the file is not being able to read it: an I/O
    // error on the read refuses the rotation, as it refuses a start.
    const before = await readOrCreateToken();
    faults.read = (what) => { if (what === 'something else') throw errno('EIO'); };

    const failure = await rotateToken().catch((error: Error) => error);

    faults.read = null;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Could not rotate the daemon token (EIO)');
    expect((failure as Error).message).not.toContain(home);
    expect(await readFile(tokenFile, 'utf8')).toBe(before + '\n');
    expect(await leftBehind()).toEqual([]);
  });

  it.skipIf(!notRoot)('leaves the old token valid when its directory cannot be written', async () => {
    const before = await readOrCreateToken();
    await chmod(tokenDirectory, 0o500);

    const failure = await rotateToken().catch((error: Error) => error);

    await chmod(tokenDirectory, 0o700);
    expect((failure as Error).message).toBe('Could not rotate the daemon token (EACCES)');
    expect(await readOrCreateToken()).toBe(before);
    expect(await leftBehind()).toEqual([]);
  });

  it.each(['ENOSPC', 'EACCES', 'EIO'])('leaves the old token valid when the replacement fails with %s', async (code) => {
    const before = await readOrCreateToken();
    faults.rename = () => { throw errno(code); };

    const failure = await rotateToken().catch((error: Error) => error);

    expect((failure as Error).message).toBe(`Could not rotate the daemon token (${code})`);
    expect((failure as Error).message).not.toContain(home);
    faults.rename = null;
    expect(await readOrCreateToken()).toBe(before);
    expect(await leftBehind()).toEqual([]);
  });

  it('leaves the old token valid when the new one cannot be written', async () => {
    const before = await readOrCreateToken();
    faults.open = (file, flags) => { if (file.endsWith('.tmp') && flags === 'wx') throw errno('ENOSPC'); };

    const failure = await rotateToken().catch((error: Error) => error);

    expect((failure as Error).message).toBe('Could not rotate the daemon token (ENOSPC)');
    faults.open = null;
    expect(await readOrCreateToken()).toBe(before);
    expect(await leftBehind()).toEqual([]);
  });

  it('refuses a symbolic link and writes nothing through it', async () => {
    await mkdir(tokenDirectory, { recursive: true });
    const target = path.join(home, 'elsewhere');
    const elsewhere = 'e'.repeat(64);
    await writeFile(target, elsewhere + '\n', { mode: 0o600 });
    await symlink(target, tokenFile);

    const failure = await rotateToken().catch((error: Error) => error);

    expect((failure as Error).message).toBe(DAEMON_TOKEN_LINK_MESSAGE);
    expect((failure as Error).message).not.toContain(home);
    expect((await lstat(tokenFile)).isSymbolicLink()).toBe(true);
    expect(await readlink(tokenFile)).toBe(target);
    expect(await readFile(target, 'utf8')).toBe(elsewhere + '\n');
    expect(await leftBehind()).toEqual([]);
    await rm(target, { force: true });
  });

  it('refuses a symbolic link that points at nothing', async () => {
    await mkdir(tokenDirectory, { recursive: true });
    await symlink(path.join(home, 'nothing-here'), tokenFile);

    await expect(rotateToken()).rejects.toThrow(DAEMON_TOKEN_LINK_MESSAGE);

    expect((await lstat(tokenFile)).isSymbolicLink()).toBe(true);
    expect(await leftBehind()).toEqual([]);
  });

  it('refuses a directory under the token file’s name', async () => {
    await mkdir(tokenFile, { recursive: true });

    await expect(rotateToken()).rejects.toThrow(DAEMON_TOKEN_ROTATE_NOT_A_FILE_MESSAGE);

    expect((await lstat(tokenFile)).isDirectory()).toBe(true);
    expect(await leftBehind()).toEqual([]);
  });

  it('refuses a symbolic link put there after the name was checked, and writes nothing through it', async () => {
    await readOrCreateToken();
    const elsewhere = path.join(home, 'elsewhere');
    await writeFile(elsewhere, 'not a token\n');
    atTheLookAtTheOldFile(() => {
      rmSync(tokenFile);
      symlinkSync(elsewhere, tokenFile);
    });

    const failure = await rotateToken().catch((error: Error) => error);

    expect((failure as Error).message).toBe('Could not rotate the daemon token (ELOOP)');
    expect(await readlink(tokenFile)).toBe(elsewhere);
    expect(await readFile(elsewhere, 'utf8')).toBe('not a token\n');
    expect(await leftBehind()).toEqual([]);
    await rm(elsewhere);
  });

  it('does not wait on a named pipe put there after the name was checked', async () => {
    await readOrCreateToken();
    atTheLookAtTheOldFile(() => {
      rmSync(tokenFile);
      execFileSync('mkfifo', [tokenFile]);
    });

    const rotating = rotateToken();
    rotating.catch(() => undefined);
    let rotated: unknown;
    try {
      rotated = await Promise.race([rotating, pause(3_000).then(() => 'still waiting to open the pipe')]);
    } finally {
      // Should it be waiting after all, a writer lets it go.
      if ((await lstat(tokenFile)).isFIFO()) {
        try { closeSync(openSync(tokenFile, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* nobody was waiting */ }
        await Promise.race([rotating.catch(() => undefined), pause(1_000)]);
      }
    }

    expect(rotated).toMatch(HEX_TOKEN);
    expect((await lstat(tokenFile)).isFile()).toBe(true);
    expect(await readFile(tokenFile, 'utf8')).toBe(rotated + '\n');
    expect(await leftBehind()).toEqual([]);
  });

  it('flushes the new token before it takes the name, and the directory after', async () => {
    await readOrCreateToken();
    faults.events = [];

    await rotateToken();

    expect(faults.events).toEqual(['flush new token', 'rename', 'flush directory']);
  });

  it('leaves the old token valid when the new one cannot be flushed', async () => {
    const before = await readOrCreateToken();
    faults.flush = (what) => { if (what === 'new token') throw errno('EIO'); };

    const failure = await rotateToken().catch((error: Error) => error);

    expect((failure as Error).message).toBe('Could not rotate the daemon token (EIO)');
    faults.flush = null;
    expect(await readOrCreateToken()).toBe(before);
    expect(await leftBehind()).toEqual([]);
  });

  it('has replaced the token even when the directory cannot be flushed', async () => {
    const before = await readOrCreateToken();
    faults.flush = (what) => { if (what === 'directory') throw errno('EIO'); };

    const rotated = await rotateToken();

    expect(rotated).not.toBe(before);
    expect(await readFile(tokenFile, 'utf8')).toBe(rotated + '\n');
    expect(await leftBehind()).toEqual([]);
  });

  it('leaves one whole token when several rotations run at once', async () => {
    await readOrCreateToken();

    const rotated = await Promise.all(Array.from({ length: 8 }, () => rotateToken()));

    const stored = (await readFile(tokenFile, 'utf8')).trim();
    expect(stored).toMatch(HEX_TOKEN);
    expect(new Set(rotated).size).toBe(8);
    expect(rotated).toContain(stored);
    expect(await leftBehind()).toEqual([]);
  });
});

describe.skipIf(!posix)('the token file as a running daemon sees it', () => {
  it('follows the file and never creates one', async () => {
    const tokens = new DaemonTokenFile();
    expect(tokens.currentDigest()).toBeNull();
    await expect(lstat(tokenFile)).rejects.toMatchObject({ code: 'ENOENT' });

    const first = await readOrCreateToken();
    expect(tokens.currentDigest()?.equals(tokenDigest(first))).toBe(true);

    const second = await rotateToken();
    expect(tokens.currentDigest()?.equals(tokenDigest(second))).toBe(true);
    expect(tokens.currentDigest()?.equals(tokenDigest(first))).toBe(false);

    await rm(tokenFile);
    expect(tokens.currentDigest()).toBeNull();
    expect(tokens.currentDigest()).toBeNull();
    await expect(lstat(tokenFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await leftBehind()).toEqual([]);
  });

  it.each([
    ['too short', async () => { await writeFile(tokenFile, 'short-token\n'); }],
    ['empty', async () => { await writeFile(tokenFile, ''); }],
    ['far too long', async () => { await writeFile(tokenFile, 'f'.repeat(64 * 1024)); }],
    ['a directory', async () => { await rm(tokenFile); await mkdir(tokenFile); }],
    ['a link to nothing', async () => { await rm(tokenFile); await symlink(path.join(home, 'nothing-here'), tokenFile); }],
  ])('has no token when the file is %s, and takes it back when it is restored', async (_label, damage) => {
    const tokens = new DaemonTokenFile();
    const token = await readOrCreateToken();
    expect(tokens.currentDigest()).not.toBeNull();

    await damage();
    expect(tokens.currentDigest()).toBeNull();

    await rm(tokenFile, { recursive: true, force: true });
    await writeToken(token);
    expect(tokens.currentDigest()?.equals(tokenDigest(token))).toBe(true);
  });

  it.skipIf(!notRoot)('has no token while the file cannot be read', async () => {
    const tokens = new DaemonTokenFile();
    const token = await readOrCreateToken();
    expect(tokens.currentDigest()).not.toBeNull();

    await chmod(tokenFile, 0o000);
    expect(tokens.currentDigest()).toBeNull();

    await chmod(tokenFile, 0o600);
    expect(tokens.currentDigest()?.equals(tokenDigest(token))).toBe(true);
  });

  it('sees a token rewritten in place, at the same size', async () => {
    const tokens = new DaemonTokenFile();
    await writeToken('a'.repeat(64));
    expect(tokens.currentDigest()?.equals(tokenDigest('a'.repeat(64)))).toBe(true);

    await writeFile(tokenFile, 'b'.repeat(64) + '\n');

    expect(tokens.currentDigest()?.equals(tokenDigest('b'.repeat(64)))).toBe(true);
  });

  it('reads a file again while it has only just changed, and from its memory once it has settled', async () => {
    let now = BigInt(Date.now()) * 1_000_000n;
    const tokens = new DaemonTokenFile(() => now);
    await writeToken('a'.repeat(64));

    // Just written: some file systems keep times to the second, so an equal
    // identity is not yet proof of equal content.
    faults.syncReads = 0;
    tokens.currentDigest();
    tokens.currentDigest();
    tokens.currentDigest();
    expect(faults.syncReads).toBe(3);

    // Read once more, well after the last change: from here the identity is enough.
    now += 3_000_000_000n;
    faults.syncReads = 0;
    expect(tokens.currentDigest()?.equals(tokenDigest('a'.repeat(64)))).toBe(true);
    tokens.currentDigest();
    tokens.currentDigest();
    expect(faults.syncReads).toBe(1);

    // A change is still seen at once.
    await writeFile(tokenFile, 'b'.repeat(64) + '\n');
    faults.syncReads = 0;
    expect(tokens.currentDigest()?.equals(tokenDigest('b'.repeat(64)))).toBe(true);
    expect(faults.syncReads).toBe(1);
  });

  it('reads the whole token when one read returns only part of it', async () => {
    // A read may return fewer bytes than asked without reaching the end. Forty
    // are enough to be a token, so a single read would authenticate a prefix.
    const token = 'c'.repeat(64);
    await writeToken(token);
    faults.maxSyncRead = 40;
    faults.syncReads = 0;

    const digest = new DaemonTokenFile().currentDigest();

    expect(digest?.equals(tokenDigest(token))).toBe(true);
    expect(digest?.equals(tokenDigest(token.slice(0, 40)))).toBe(false);
    expect(faults.syncReads).toBe(2);
  });

  it('has no token for a file written to while it was being read, and reads it again', async () => {
    const tokens = new DaemonTokenFile();
    await writeToken('a'.repeat(64));
    faults.afterSyncRead = () => writeFileSync(tokenFile, 'b'.repeat(80) + '\n');

    // It has the old bytes in hand, and the file no longer holds them.
    expect(tokens.currentDigest()).toBeNull();

    expect(tokens.currentDigest()?.equals(tokenDigest('b'.repeat(80)))).toBe(true);
  });

  it('distinguishes tokens that differ only in an unpaired surrogate', () => {
    const base = 'c'.repeat(40);
    expect(tokenDigest(base + '\ud800').equals(tokenDigest(base + '\ud801'))).toBe(false);
    expect(tokenDigest(base + '\ud800').equals(tokenDigest(base + '�'))).toBe(false);
  });
});

/** TmuxControl that never starts a subprocess. */
class QuietTmux extends TmuxControl {
  override selectPane(): void {}
  override killPane(): void {}
  override resizePane(): void {}
  override sendKeysHex(): void {}
}

interface Client {
  socket: WebSocket;
  frames: any[];
  binary: Buffer[];
  closed: Promise<{ code: number; reason: string }>;
  isClosed: () => boolean;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!posix)('a running loopback daemon and its token file', () => {
  const SWEEP_MS = 40;
  const WORKSPACE = { revision: 1, projects: [] };
  const projects: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await Promise.all(projects.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /** One daemon's listener: a real server, wired as `runDaemon` wires it. */
  async function listener(opts: {
    sweepMs?: number;
    workspaceProvider?: ConnectionDeps['workspaceProvider'];
  } = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'psyche-daemon-rotate-project-'));
    projects.push(root);
    await mkdir(path.join(root, '.psyche'), { recursive: true });
    await writeFile(
      path.join(root, '.psyche', 'psyche.config.json'),
      JSON.stringify({ panes: [{ id: 'psyche-1', paneId: PANE }] }),
    );
    const tmux = new QuietTmux('psyche-rotate-test');
    const paneOutput = new PaneOutputFanout(tmux);
    const served: number[] = [];
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: verifyLoopbackClient });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const serving = serveLoopbackConnections(server, {
      tokens: new DaemonTokenFile(),
      sweepMs: opts.sweepMs ?? SWEEP_MS,
      connection: {
        projectRoot: root,
        serverVersion: 'test',
        tmux,
        paneOutput,
        controlRuntime: { submit: async () => { throw new Error('no control command is expected here'); } },
        ownerEpoch: 1,
        workspaceProvider: opts.workspaceProvider ?? (async () => { served.push(Date.now()); return WORKSPACE as never; }),
      },
    });
    cleanups.push(async () => {
      serving.stop();
      paneOutput.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { port: (server.address() as AddressInfo).port, tmux: tmux as EventEmitter, served };
  }

  async function connect(port: number, bearer?: string): Promise<Client> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, bearer ? { headers: { Authorization: `Bearer ${bearer}` } } : {});
    const frames: any[] = [];
    const binary: Buffer[] = [];
    let closedNow = false;
    socket.on('message', (data, isBinary) => {
      if (isBinary) binary.push(data as Buffer);
      else frames.push(JSON.parse(String(data)));
    });
    socket.on('error', () => undefined);
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.once('close', (code, reason) => { closedNow = true; resolve({ code, reason: String(reason) }); });
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    cleanups.push(() => socket.terminate());
    return { socket, frames, binary, closed, isClosed: () => closedNow };
  }

  /** Send one frame and wait for the next frame back, or for the close. */
  async function exchange(client: Client, frame: unknown): Promise<void> {
    const baseline = client.frames.length;
    client.socket.send(JSON.stringify(frame));
    await waitFor(() => client.frames.length > baseline || client.isClosed(), `a reply to ${JSON.stringify(frame)}`);
  }

  async function hello(port: number, token: string): Promise<Client> {
    const client = await connect(port);
    await exchange(client, { type: 'hello', token });
    return client;
  }

  const welcomed = (client: Client) => client.frames.some((frame) => frame.type === 'welcome');

  it('refuses the old token in hello and in a bearer header once it is rotated', async () => {
    const before = await readOrCreateToken();
    const { port, served } = await listener();
    expect(welcomed(await hello(port, before))).toBe(true);

    const rotated = await rotateToken();

    const old = await hello(port, before);
    expect(old.frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
    expect(await old.closed).toMatchObject({ code: 4401 });

    const oldBearer = await connect(port, before);
    await exchange(oldBearer, { type: 'workspace.snapshot', requestId: 'r1' });
    expect(oldBearer.frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'hello required' }]);
    expect(await oldBearer.closed).toMatchObject({ code: 4401 });
    expect(served).toEqual([]);

    expect(welcomed(await hello(port, rotated))).toBe(true);
    const newBearer = await connect(port, rotated);
    await waitFor(() => welcomed(newBearer), 'a welcome for the new bearer token');
    await exchange(newBearer, { type: 'workspace.snapshot', requestId: 'r2' });
    expect(newBearer.frames.at(-1)).toMatchObject({ type: 'workspace.snapshot.result', requestId: 'r2' });
  });

  it('refuses the next request of a connection opened with the old token, and closes it', async () => {
    const before = await readOrCreateToken();
    // A sweep that never comes: the request itself must be what is refused.
    const { port, served } = await listener({ sweepMs: 60 * 60 * 1000 });
    const client = await hello(port, before);
    await exchange(client, { type: 'workspace.snapshot', requestId: 'r1' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'workspace.snapshot.result' });
    expect(served).toHaveLength(1);

    await rotateToken();
    client.frames.length = 0;
    client.socket.send(JSON.stringify({ type: 'workspace.snapshot', requestId: 'r2' }));
    client.socket.send(JSON.stringify({ type: 'workspace.snapshot', requestId: 'r3' }));

    expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect(client.frames).toEqual([{
      type: 'error',
      code: 'token_rotated',
      message: 'the daemon token was replaced: read it again and reconnect',
    }]);
    expect(served).toHaveLength(1);
  });

  it('closes a silent connection at the sweep, and its output stream stops', async () => {
    const before = await readOrCreateToken();
    const { port, tmux } = await listener();
    const client = await hello(port, before);
    await exchange(client, { type: 'panes.attach', requestId: 'r1', id: PANE });
    expect(client.frames.at(-1)).toMatchObject({ type: 'panes.attach.result' });
    expect(client.binary).toEqual([]);
    tmux.emit('output', PANE, Buffer.from('before rotation'));
    await waitFor(() => client.binary.length === 1, 'pane output before the rotation');

    await rotateToken();

    expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'token_rotated' });
    tmux.emit('output', PANE, Buffer.from('after rotation'));
    await pause(SWEEP_MS * 2);
    expect(client.binary).toHaveLength(1);
  });

  it('pushes no pane output to the old token once it is rotated, without waiting for the sweep', async () => {
    const before = await readOrCreateToken();
    // A sweep that never comes: the push itself must be what is refused, so
    // that a new token printed into the pane after the rotation (by
    // `--print-token`, or by reading the file) never reaches the old holder.
    const { port, tmux } = await listener({ sweepMs: 60 * 60 * 1000 });
    const client = await hello(port, before);
    await exchange(client, { type: 'panes.attach', requestId: 'r1', id: PANE });
    expect(client.frames.at(-1)).toMatchObject({ type: 'panes.attach.result' });
    tmux.emit('output', PANE, Buffer.from('before rotation'));
    await waitFor(() => client.binary.length === 1, 'pane output before the rotation');

    const rotated = await rotateToken();
    tmux.emit('output', PANE, Buffer.from(`token: ${rotated}`));

    expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'token_rotated' });
    expect(client.binary).toHaveLength(1);
    expect(Buffer.concat(client.binary).toString('utf8')).not.toContain(rotated);
  });

  it('says once that connections were closed, and once that the file cannot be used', async () => {
    const before = await readOrCreateToken();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cleanups.push(() => { log.mockRestore(); error.mockRestore(); });
    const { port } = await listener();
    const one = await hello(port, before);
    const two = await hello(port, before);

    await rm(tokenFile);
    await one.closed;
    await two.closed;
    await pause(SWEEP_MS * 5);

    expect(log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('connection(s)'))).toEqual([
      '[daemon] the token is no longer the one 2 connection(s) used: closed',
    ]);
    const unusable = error.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('token file'));
    expect(unusable).toEqual([
      '[daemon] the token file cannot be used: no client can authenticate until it is restored or rotated',
    ]);
    expect(unusable.join('')).not.toContain(home);

    // Usable again, then unusable again: said a second time.
    await writeToken(before);
    await pause(SWEEP_MS * 3);
    await rm(tokenFile);
    await pause(SWEEP_MS * 5);
    expect(error.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('token file'))).toHaveLength(2);
  });

  it('prints the new token only once a connection that used the old one is closed', async () => {
    // The command may be run in a pane that the holder of the old token is watching.
    const before = await readOrCreateToken();
    const { port, tmux } = await listener();
    const watcher = await hello(port, before);
    await exchange(watcher, { type: 'panes.attach', requestId: 'r1', id: PANE });
    let closedWhenPrinted: boolean | null = null;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      closedWhenPrinted = watcher.isClosed();
      // What the terminal shows is what the pane's watchers are sent.
      tmux.emit('output', PANE, Buffer.from(String(chunk)));
      return true;
    }) as never);
    cleanups.push(() => { stdout.mockRestore(); stderr.mockRestore(); });

    await runDaemon({ rotateToken: true, rotateSettleMs: 1000, projectRoot: home });

    stdout.mockRestore();
    stderr.mockRestore();
    const rotated = (await readFile(tokenFile, 'utf8')).trim();
    expect(closedWhenPrinted).toBe(true);
    expect(Buffer.concat(watcher.binary).toString('utf8')).not.toContain(rotated);
    expect(await watcher.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
  });

  it('accepts only the new token after a restart', async () => {
    const before = await readOrCreateToken();
    const rotated = await rotateToken();

    // A daemon that starts now reads the file as it is.
    expect(await readOrCreateToken()).toBe(rotated);
    const { port } = await listener();

    expect((await hello(port, before)).frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
    expect(welcomed(await hello(port, rotated))).toBe(true);
  });

  it('drops the old connections of every daemon that shares the file', async () => {
    const before = await readOrCreateToken();
    const one = await listener();
    const two = await listener();
    const first = await hello(one.port, before);
    const second = await hello(two.port, before);
    expect(welcomed(first) && welcomed(second)).toBe(true);

    const rotated = await rotateToken();

    expect(await first.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect(await second.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect(welcomed(await hello(one.port, rotated))).toBe(true);
    expect(welcomed(await hello(two.port, rotated))).toBe(true);
  });

  it('never serves a request under the old token, whichever of hello and rotation is checked first', async () => {
    let current = await readOrCreateToken();
    // A sweep that never comes: only the checks made on frames are at work.
    const { port, served } = await listener({ sweepMs: 60 * 60 * 1000 });
    const seen = { welcomedThenClosed: 0, refused: 0 };

    for (let round = 0; round < 8; round += 1) {
      const client = await connect(port);
      let rotated: string;
      if (round % 2 === 0) {
        // The hello is on its way when the rotation starts.
        const rotation = rotateToken();
        client.socket.send(JSON.stringify({ type: 'hello', token: current }));
        rotated = await rotation;
      } else {
        // The rotation has landed before the hello is sent.
        rotated = await rotateToken();
        client.socket.send(JSON.stringify({ type: 'hello', token: current }));
      }
      await waitFor(() => client.frames.length > 0 || client.isClosed(), 'an answer to the hello');
      const before = served.length;

      if (welcomed(client)) {
        // The hello was checked before the rotation landed. Its next request must not be served.
        client.socket.send(JSON.stringify({ type: 'workspace.snapshot', requestId: `r${round}` }));
        expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
        expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'token_rotated' });
        seen.welcomedThenClosed += 1;
      } else {
        expect(client.frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
        expect(await client.closed).toMatchObject({ code: 4401 });
        seen.refused += 1;
      }
      expect(served.length).toBe(before);
      current = rotated;
    }

    expect(seen.refused).toBeGreaterThanOrEqual(4);
    expect(seen.welcomedThenClosed + seen.refused).toBe(8);
  });

  it('keeps the old token, and its connections, when a rotation fails', async () => {
    const before = await readOrCreateToken();
    const { port } = await listener();
    const client = await hello(port, before);
    faults.rename = () => { throw errno('ENOSPC'); };

    await expect(rotateToken()).rejects.toThrow('Could not rotate the daemon token (ENOSPC)');
    faults.rename = null;
    await pause(SWEEP_MS * 4);

    await exchange(client, { type: 'workspace.snapshot', requestId: 'r1' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'workspace.snapshot.result', requestId: 'r1' });
    expect(welcomed(await hello(port, before))).toBe(true);
  });

  it('closes connections when the file is deleted, creates nothing, and takes the file back when it returns', async () => {
    const before = await readOrCreateToken();
    const { port } = await listener();
    const client = await hello(port, before);
    expect(welcomed(client)).toBe(true);

    await rm(tokenFile);

    expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect((await hello(port, before)).frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
    await pause(SWEEP_MS * 3);
    await expect(lstat(tokenFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await leftBehind()).toEqual([]);

    // The same daemon, no restart.
    await writeToken(before);
    expect(welcomed(await hello(port, before))).toBe(true);
  });

  it.skipIf(!notRoot)('closes connections while the file cannot be read, and creates nothing', async () => {
    const before = await readOrCreateToken();
    const { port } = await listener();
    const client = await hello(port, before);

    await chmod(tokenFile, 0o000);

    expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect((await hello(port, before)).frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
    expect(await leftBehind()).toEqual([]);

    await chmod(tokenFile, 0o600);
    expect(await readFile(tokenFile, 'utf8')).toBe(before + '\n');
    expect(welcomed(await hello(port, before))).toBe(true);
  });

  it('leaves a connection alone while the token stays the same, even if the file is touched', async () => {
    const before = await readOrCreateToken();
    const { port } = await listener();
    const client = await hello(port, before);

    await pause(SWEEP_MS * 3);
    const later = new Date(Date.now() + 60_000);
    await utimes(tokenFile, later, later);
    await writeToken(before);
    await pause(SWEEP_MS * 3);

    await exchange(client, { type: 'workspace.snapshot', requestId: 'r1' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'workspace.snapshot.result', requestId: 'r1' });
    expect(client.isClosed()).toBe(false);
  });

  it('is what the daemon gives its listener, with a five second sweep', () => {
    expect(TOKEN_SWEEP_MS).toBe(5000);
    expect(ROTATE_SETTLE_MS).toBe(6000);
    const source = readFileSync(new URL('../../src/daemon/index.ts', import.meta.url), 'utf8');
    const start = source.slice(source.indexOf('export async function runDaemon('), source.indexOf('export interface LoopbackTokens'));
    expect(start.length).toBeGreaterThan(1000);
    expect(start).toContain('serveLoopbackConnections(wss, {');
    expect(start).not.toContain('sweepMs');
    expect(start).toContain('opts.rotateSettleMs ?? ROTATE_SETTLE_MS');
    expect(start).not.toContain('new Connection(');
    // The daemon keeps no copy of the token to compare against.
    expect(start).not.toMatch(/const token = /);
    expect(source).not.toContain('tokensMatch');
  });
});

/**
 * A real socket stops transmitting as soon as it starts to close, so it cannot
 * show whether the daemon itself stops sending. This one keeps recording.
 */
class RecordingSocket extends EventEmitter {
  readonly sent: any[] = [];
  readonly binary: Buffer[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  bufferedAmount = 0;
  send(data: string | Buffer): void {
    if (typeof data === 'string') this.sent.push(JSON.parse(data));
    else this.binary.push(data);
  }
  close(code: number, reason: string): void { this.closes.push({ code, reason }); }
  deliver(frame: unknown): void { this.emit('message', Buffer.from(JSON.stringify(frame), 'utf8'), false); }
}

describe('a connection whose token has been replaced', () => {
  const OLD = 'a'.repeat(64);
  const NEW = 'b'.repeat(64);
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function connection(
    workspaceProvider: ConnectionDeps['workspaceProvider'],
    opts: { controlRuntime?: ConnectionDeps['controlRuntime']; paneOutput?: ConnectionDeps['paneOutput'] } = {},
  ) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'psyche-daemon-revoked-'));
    roots.push(root);
    await mkdir(path.join(root, '.psyche'), { recursive: true });
    await writeFile(
      path.join(root, '.psyche', 'psyche.config.json'),
      JSON.stringify({ panes: [{ id: 'psyche-1', paneId: PANE }] }),
    );
    const ws = new RecordingSocket();
    const tmux = new QuietTmux('psyche-revoked-test');
    const state = { token: OLD as string | null };
    const conn = new Connection(ws as never, {
      tokens: { currentDigest: () => (state.token === null ? null : tokenDigest(state.token)) },
      headerDigest: tokenDigest(OLD),
      projectRoot: root,
      serverVersion: 'test',
      tmux,
      paneOutput: opts.paneOutput ?? new PaneOutputFanout(tmux),
      controlRuntime: opts.controlRuntime
        ?? { submit: async () => { throw new Error('no control command is expected here'); } },
      ownerEpoch: 1,
      workspaceProvider,
    });
    conn.bind();
    return { ws, tmux: tmux as EventEmitter, conn, state, root };
  }

  it('is sent the reason once, then nothing: no reply already owed, no pane output, no answer to a new frame', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const { ws, tmux, conn, state } = await connection(async () => { asked += 1; await held; return { revision: 1, projects: [] } as never; });
    ws.deliver({ type: 'panes.attach', requestId: 'r1', id: PANE });
    await waitFor(() => ws.sent.some((frame) => frame.type === 'panes.attach.result'), 'the attach');
    expect(ws.binary).toEqual([]);
    tmux.emit('output', PANE, Buffer.from('before'));
    expect(ws.binary).toHaveLength(1);
    ws.deliver({ type: 'workspace.snapshot', requestId: 'slow' });
    await waitFor(() => asked === 1, 'the slow request to start');
    ws.sent.length = 0;

    state.token = NEW;
    expect(conn.enforceToken()).toBe(false);

    expect(ws.sent).toEqual([{
      type: 'error',
      code: 'token_rotated',
      message: 'the daemon token was replaced: read it again and reconnect',
    }]);
    expect(ws.closes).toEqual([{ code: 4401, reason: 'token rotated' }]);
    expect(conn.tokenRevoked).toBe(true);

    tmux.emit('output', PANE, Buffer.from('after'));
    release?.();
    ws.deliver({ type: 'workspace.snapshot', requestId: 'again' });
    ws.deliver({ type: 'hello', token: NEW });
    ws.deliver({ type: 'workspace.snapshot', requestId: 'with the new token' });
    await pause(40);

    expect(ws.binary).toHaveLength(1);
    expect(ws.sent).toHaveLength(1);
    expect(ws.closes).toHaveLength(1);
    expect(asked).toBe(1);
    expect(conn.enforceToken()).toBe(false);
  });

  it('gives up its place in the output fan-out', async () => {
    let subscribed = 0;
    let unsubscribed = 0;
    const { ws, conn, state } = await connection(undefined, {
      paneOutput: { subscribe: () => { subscribed += 1; return () => { unsubscribed += 1; }; } },
    });
    ws.deliver({ type: 'panes.attach', requestId: 'r1', id: PANE });
    await waitFor(() => ws.sent.some((frame) => frame.type === 'panes.attach.result'), 'the attach');
    expect([subscribed, unsubscribed]).toEqual([1, 0]);

    state.token = NEW;
    conn.enforceToken();

    expect([subscribed, unsubscribed]).toEqual([1, 1]);
  });

  it('starts no stream for an attach that was still being looked up when the token was replaced', async () => {
    let subscribed = 0;
    const { ws, conn, state } = await connection(undefined, {
      paneOutput: { subscribe: () => { subscribed += 1; return () => undefined; } },
    });
    ws.sent.length = 0;

    // The attach reads the project's configuration before it does anything else.
    ws.deliver({ type: 'panes.attach', requestId: 'r1', id: PANE });
    state.token = NEW;
    expect(conn.enforceToken()).toBe(false);
    await pause(60);

    expect(subscribed).toBe(0);
    expect(ws.sent).toEqual([expect.objectContaining({ type: 'error', code: 'token_rotated' })]);
  });

  it('submits no further control command for a request that was under way when the token was replaced', async () => {
    const submitted: string[] = [];
    const settings = { state: null as null | { token: string | null } };
    const { ws, state, root } = await connection(undefined, {
      controlRuntime: {
        submit: async (command) => {
          submitted.push(command.kind);
          // The token is replaced while the first lane is being spawned.
          if (settings.state) settings.state.token = NEW;
          throw new Error('synthetic lane failure');
        },
      },
    });
    settings.state = state;
    ws.sent.length = 0;

    ws.deliver({
      type: 'panes.spawnMany',
      requestId: 'batch',
      idempotencyKey: 'batch-1',
      launches: [
        { cwd: root, title: 'one' },
        { cwd: root, title: 'two' },
        { cwd: root, title: 'three' },
        { cwd: root, title: 'four' },
      ],
    });
    await waitFor(() => ws.closes.length > 0, 'the connection to be closed');
    await pause(40);

    expect(submitted).toEqual(['pane.spawn']);
    expect(ws.sent).toEqual([expect.objectContaining({ type: 'error', code: 'token_rotated' })]);
    expect(ws.closes).toEqual([{ code: 4401, reason: 'token rotated' }]);
  });

  it('is closed and reported once, however long its socket takes to finish closing', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'psyche-daemon-revoked-'));
    roots.push(root);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const state = { token: OLD };
    const tmux = new QuietTmux('psyche-revoked-test');
    const server = new EventEmitter();
    const serving = serveLoopbackConnections(server as never, {
      tokens: { currentDigest: () => tokenDigest(state.token) },
      sweepMs: 15,
      connection: {
        projectRoot: root,
        serverVersion: 'test',
        tmux,
        paneOutput: new PaneOutputFanout(tmux),
        controlRuntime: { submit: async () => { throw new Error('no control command is expected here'); } },
        ownerEpoch: 1,
      },
    });
    // Its close event never comes: the peer has not answered the close frame.
    const ws = new RecordingSocket();
    server.emit('connection', ws, { headers: { authorization: `Bearer ${OLD}` } });
    expect(ws.sent).toEqual([{ type: 'welcome', protocol: 0, serverVersion: 'test' }]);

    state.token = NEW;
    await pause(120);
    serving.stop();
    const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('connection(s)'));
    log.mockRestore();

    expect(lines).toEqual(['[daemon] the token is no longer the one 1 connection(s) used: closed']);
    expect(ws.closes).toEqual([{ code: 4401, reason: 'token rotated' }]);
    expect(ws.sent.filter((frame) => frame.code === 'token_rotated')).toHaveLength(1);
  });

  it('is closed when there is no usable token at all', async () => {
    const { ws, conn, state } = await connection(async () => ({ revision: 1, projects: [] }) as never);
    ws.sent.length = 0;

    state.token = null;
    ws.deliver({ type: 'workspace.snapshot', requestId: 'r1' });
    await pause(20);

    expect(ws.sent).toEqual([expect.objectContaining({ type: 'error', code: 'token_rotated' })]);
    expect(ws.closes).toEqual([{ code: 4401, reason: 'token rotated' }]);
    expect(conn.enforceToken(tokenDigest(OLD))).toBe(false);
  });

  it('is left alone before it has authenticated: that is the deadline’s business', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'psyche-daemon-revoked-'));
    roots.push(root);
    const ws = new RecordingSocket();
    const tmux = new QuietTmux('psyche-revoked-test');
    const conn = new Connection(ws as never, {
      tokens: { currentDigest: () => null },
      headerDigest: null,
      projectRoot: root,
      serverVersion: 'test',
      tmux,
      paneOutput: new PaneOutputFanout(tmux),
      controlRuntime: { submit: async () => { throw new Error('no control command is expected here'); } },
      ownerEpoch: 1,
    });
    conn.bind();

    expect(conn.enforceToken()).toBe(true);
    expect(ws.sent).toEqual([]);
    expect(ws.closes).toEqual([]);

    ws.deliver({ type: 'hello', token: OLD });
    await pause(10);
    expect(ws.sent).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
    expect(ws.closes).toEqual([{ code: 4401, reason: 'unauthorized' }]);
    ws.emit('close');
  });
});

describe.skipIf(!posix)('psyche daemon --rotate-token', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function captureStdout(onWrite?: () => void): string[] {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      onWrite?.();
      written.push(String(chunk));
      return true;
    }) as never);
    // What the command says while it waits holds no token; it is checked below.
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    }) as never);
    return written;
  }
  const said: string[] = [];
  beforeEach(() => { said.length = 0; });

  it('prints the new token only after the wait, and says nothing secret while it waits', async () => {
    await readOrCreateToken();
    let rotatedAt = 0;
    let printedAt = 0;
    faults.rename = () => { rotatedAt = Date.now(); };
    const written = captureStdout(() => { printedAt = Date.now(); });

    await runDaemon({ rotateToken: true, rotateSettleMs: 300, projectRoot: home });

    vi.restoreAllMocks();
    expect(printedAt - rotatedAt).toBeGreaterThanOrEqual(295);
    expect(said).toEqual(['Token replaced. Waiting for running daemons to close connections that used the old one...\n']);
    expect(said.join('')).not.toContain(written[0].trim());
    expect(said.join('')).not.toContain(home);
  });

  it('is read from the command line', () => {
    expect(parseDaemonArgs(['--rotate-token'])).toEqual({ rotateToken: true });
    // The wait before printing cannot be shortened from the command line.
    expect(parseDaemonArgs(['--rotate-token', '--rotate-settle-ms', '0', '--rotateSettleMs=0'])).toEqual({ rotateToken: true });
    expect(parseDaemonArgs(['--print-token'])).toEqual({ printToken: true });
    expect(parseDaemonArgs([])).toEqual({});
  });

  it('replaces the token, prints the new one and starts nothing', async () => {
    const before = await readOrCreateToken();
    const written = captureStdout();

    await runDaemon({ rotateToken: true, rotateSettleMs: 0, projectRoot: home });

    vi.restoreAllMocks();
    expect(written).toHaveLength(1);
    const printed = written[0].trimEnd();
    expect(written[0]).toBe(printed + '\n');
    expect(printed).toMatch(HEX_TOKEN);
    expect(printed).not.toBe(before);
    expect(await readFile(tokenFile, 'utf8')).toBe(printed + '\n');
  });

  it('prints the token once when asked to rotate and to print', async () => {
    const written = captureStdout();

    await runDaemon({ rotateToken: true, printToken: true, rotateSettleMs: 0, projectRoot: home });

    vi.restoreAllMocks();
    expect(written).toHaveLength(1);
    expect(await readFile(tokenFile, 'utf8')).toBe(written[0]);
  });

  it('replaces a token file that printing refuses', async () => {
    await mkdir(tokenDirectory, { recursive: true });
    await writeFile(tokenFile, 'short-token\n', { mode: 0o600 });
    await expect(runDaemon({ printToken: true, projectRoot: home })).rejects.toThrow(DAEMON_TOKEN_INVALID_MESSAGE);
    expect(await readFile(tokenFile, 'utf8')).toBe('short-token\n');
    const written = captureStdout();

    await runDaemon({ rotateToken: true, rotateSettleMs: 0, projectRoot: home });

    vi.restoreAllMocks();
    expect(written.join('')).toMatch(/^[0-9a-f]{64}\n$/);
  });

  it('prints nothing when the rotation is refused', async () => {
    await mkdir(tokenDirectory, { recursive: true });
    await symlink(path.join(home, 'nothing-here'), tokenFile);
    const written = captureStdout();

    await expect(runDaemon({ rotateToken: true, rotateSettleMs: 0, projectRoot: home })).rejects.toThrow(DAEMON_TOKEN_LINK_MESSAGE);

    vi.restoreAllMocks();
    expect(written).toEqual([]);
  });
});
