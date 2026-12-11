import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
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

/** Faults a test can put in the way of the token module's file calls. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => void),
  open: null as null | ((file: string, flags: unknown) => void),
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

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const patched = {
    ...actual,
    rename: async (from: string, to: string) => { faults.rename?.(from, to); return actual.rename(from, to); },
    open: async (file: string, flags?: unknown, mode?: unknown) => {
      faults.open?.(file, flags);
      return actual.open(file, flags as never, mode as never);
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
  await chmod(tokenDirectory, 0o700).catch(() => undefined);
  await rm(tokenDirectory, { recursive: true, force: true });
});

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
      JSON.stringify({ panes: [{ id: 'psyche-1', paneId: '%3' }] }),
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
    await exchange(client, { type: 'panes.attach', requestId: 'r1', id: '%3' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'panes.attach.result' });
    client.binary.length = 0;
    tmux.emit('output', '%3', Buffer.from('before rotation'));
    await waitFor(() => client.binary.length === 1, 'pane output before the rotation');
    expect(tmux.listenerCount('output')).toBe(1);

    await rotateToken();

    expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'token_rotated' });
    tmux.emit('output', '%3', Buffer.from('after rotation'));
    await pause(SWEEP_MS * 2);
    expect(client.binary).toHaveLength(1);
  });

  it('sends nothing more to a connection once its token is rotated, not even a reply already owed', async () => {
    const before = await readOrCreateToken();
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const { port } = await listener({
      workspaceProvider: async () => { asked += 1; await held; return WORKSPACE as never; },
    });
    const client = await hello(port, before);
    client.frames.length = 0;
    client.socket.send(JSON.stringify({ type: 'workspace.snapshot', requestId: 'slow' }));
    await waitFor(() => asked === 1, 'the slow request to start');

    await rotateToken();
    expect(await client.closed).toMatchObject({ code: 4401 });
    release?.();
    await pause(SWEEP_MS * 2);

    expect(client.frames).toEqual([expect.objectContaining({ type: 'error', code: 'token_rotated' })]);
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

  it('never lets a hello that races a rotation keep working with the old token', async () => {
    let current = await readOrCreateToken();
    const { port, served } = await listener({ sweepMs: 60 * 60 * 1000 });

    for (let round = 0; round < 12; round += 1) {
      const client = await connect(port);
      const rotation = rotateToken();
      client.socket.send(JSON.stringify({ type: 'hello', token: current }));
      const rotated = await rotation;
      await waitFor(() => client.frames.length > 0 || client.isClosed(), 'an answer to the racing hello');
      const before = served.length;

      if (welcomed(client)) {
        // The hello was checked before the rotation landed. Its next request must not be served.
        client.socket.send(JSON.stringify({ type: 'workspace.snapshot', requestId: `r${round}` }));
        expect(await client.closed).toMatchObject({ code: 4401, reason: 'token rotated' });
        expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'token_rotated' });
      } else {
        expect(client.frames).toEqual([{ type: 'error', code: 'unauthorized', message: 'bad token' }]);
      }
      expect(served.length).toBe(before);
      current = rotated;
    }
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
    const source = readFileSync(new URL('../../src/daemon/index.ts', import.meta.url), 'utf8');
    const start = source.slice(source.indexOf('export async function runDaemon('), source.indexOf('export interface LoopbackTokens'));
    expect(start.length).toBeGreaterThan(1000);
    expect(start).toContain('serveLoopbackConnections(wss, {');
    expect(start).not.toContain('sweepMs');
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

  async function connection(workspaceProvider: ConnectionDeps['workspaceProvider']) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'psyche-daemon-revoked-'));
    roots.push(root);
    await mkdir(path.join(root, '.psyche'), { recursive: true });
    await writeFile(
      path.join(root, '.psyche', 'psyche.config.json'),
      JSON.stringify({ panes: [{ id: 'psyche-1', paneId: '%3' }] }),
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
      paneOutput: new PaneOutputFanout(tmux),
      controlRuntime: { submit: async () => { throw new Error('no control command is expected here'); } },
      ownerEpoch: 1,
      workspaceProvider,
    });
    conn.bind();
    return { ws, tmux: tmux as EventEmitter, conn, state };
  }

  it('is sent the reason once, then nothing: no reply already owed, no pane output, no answer to a new frame', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const { ws, tmux, conn, state } = await connection(async () => { asked += 1; await held; return { revision: 1, projects: [] } as never; });
    ws.deliver({ type: 'panes.attach', requestId: 'r1', id: '%3' });
    await waitFor(() => ws.sent.some((frame) => frame.type === 'panes.attach.result'), 'the attach');
    tmux.emit('output', '%3', Buffer.from('before'));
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
    expect(tmux.listenerCount('output')).toBe(1);

    tmux.emit('output', '%3', Buffer.from('after'));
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

  function captureStdout(): string[] {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as never);
    return written;
  }

  it('is read from the command line', () => {
    expect(parseDaemonArgs(['--rotate-token'])).toEqual({ rotateToken: true });
    expect(parseDaemonArgs(['--print-token'])).toEqual({ printToken: true });
    expect(parseDaemonArgs([])).toEqual({});
  });

  it('replaces the token, prints the new one and starts nothing', async () => {
    const before = await readOrCreateToken();
    const written = captureStdout();

    await runDaemon({ rotateToken: true, projectRoot: home });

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

    await runDaemon({ rotateToken: true, printToken: true, projectRoot: home });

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

    await runDaemon({ rotateToken: true, projectRoot: home });

    vi.restoreAllMocks();
    expect(written.join('')).toMatch(/^[0-9a-f]{64}\n$/);
  });

  it('prints nothing when the rotation is refused', async () => {
    await mkdir(tokenDirectory, { recursive: true });
    await symlink(path.join(home, 'nothing-here'), tokenFile);
    const written = captureStdout();

    await expect(runDaemon({ rotateToken: true, projectRoot: home })).rejects.toThrow(DAEMON_TOKEN_LINK_MESSAGE);

    vi.restoreAllMocks();
    expect(written).toEqual([]);
  });
});
