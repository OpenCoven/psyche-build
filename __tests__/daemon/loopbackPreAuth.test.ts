import { execFileSync } from 'node:child_process';
import { closeSync, constants as fsConstants, openSync, readFileSync } from 'node:fs';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile,
} from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { verifyLoopbackClient } from '../../src/daemon/loopbackOrigin.js';

/**
 * The loopback daemon before authentication: which upgrade requests it takes,
 * and what it does with a token file it cannot use.
 *
 * The listener is a real WebSocket server on 127.0.0.1 using the daemon's own
 * `verifyClient`. Token files are made in a temporary home directory.
 */

const posix = process.platform !== 'win32';
const notRoot = process.getuid?.() !== 0;

/** What the daemon says about a FIFO, a device or a socket at the token path. */
const DAEMON_TOKEN_NOT_A_FILE_TEXT =
  'Could not read the daemon token: the token file is not a regular file, and was left as it is. '
  + 'Restore the token file, or delete what is there to create a new token.';

/** Where the token module is told the user's configuration lives. */
let home: string;

vi.mock('../../src/control/credentialPaths.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/control/credentialPaths.js')>(),
  psycheUserConfigDirectory: () => path.join(home, '.config', 'psyche'),
}));

describe('loopback WebSocket: requests from a browser', () => {
  let server: WebSocketServer;
  let port: number;
  let accepted = 0;

  beforeEach(async () => {
    accepted = 0;
    server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: verifyLoopbackClient });
    server.on('connection', () => { accepted += 1; });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function attempt(headers: Record<string, string>): Promise<'open' | number> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
      socket.once('open', () => { socket.close(); resolve('open'); });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once('error', (error) => {
        if (!/Unexpected server response/.test(error.message)) reject(error);
      });
    });
  }

  it('accepts a client that sends no Origin', async () => {
    expect(await attempt({})).toBe('open');
    expect(await attempt({ Authorization: 'Bearer synthetic-token' })).toBe('open');
    expect(accepted).toBe(2);
  });

  it.each([
    'https://example.test',
    'http://127.0.0.1:47123',
    'http://localhost:1420',
    'tauri://localhost',
    'file://',
    'null',
    '',
  ])('refuses the upgrade when Origin is %j', async (origin) => {
    expect(await attempt({ Origin: origin })).toBe(403);
    expect(accepted).toBe(0);
  });

  it('refuses a browser even when the request carries a bearer header', async () => {
    expect(await attempt({ Origin: 'https://example.test', Authorization: 'Bearer synthetic-token' })).toBe(403);
    expect(await attempt({ 'Sec-WebSocket-Origin': 'https://example.test' })).toBe(403);
    expect(accepted).toBe(0);
  });

  it('is what the daemon gives its listener', () => {
    const source = readFileSync(new URL('../../src/daemon/index.ts', import.meta.url), 'utf8');
    expect(source).toContain('verifyClient: verifyLoopbackClient,');
    expect(source.match(/verifyClient/g)).toHaveLength(1);
  });
});

describe.skipIf(!posix)('loopback daemon token file', () => {
  const tokenDirectory = () => path.join(home, '.config', 'psyche');
  const tokenFile = () => path.join(tokenDirectory(), 'token');

  /**
   * A fresh copy of the module, as a newly started daemon would load it. The
   * module works out its directory when it is loaded.
   */
  async function load() {
    vi.resetModules();
    return import('../../src/daemon/token.js');
  }

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'psyche-daemon-token-'));
  });
  afterEach(async () => {
    await chmod(tokenDirectory(), 0o700).catch(() => undefined);
    await chmod(tokenFile(), 0o600).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  });

  it('creates a token when there is none, for the owner only, and keeps it across restarts', async () => {
    const first = await (await load()).readOrCreateToken();

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
    expect((await stat(tokenDirectory())).mode & 0o777).toBe(0o700);
    expect(await readdir(tokenDirectory())).toEqual(['token']);
    expect(await (await load()).readOrCreateToken()).toBe(first);
  });

  it.skipIf(!notRoot)('does not replace a token it is not allowed to read', async () => {
    const first = await (await load()).readOrCreateToken();
    await chmod(tokenFile(), 0o000);

    const failure = await (await load()).readOrCreateToken().catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Could not read the daemon token (EACCES)');
    await chmod(tokenFile(), 0o600);
    expect((await readFile(tokenFile(), 'utf8')).trim()).toBe(first);
    // Once it can be read again the same token is back, with no restart needed.
    expect(await (await load()).readOrCreateToken()).toBe(first);
  });

  it.each([
    ['empty', ''],
    ['cut short', 'synthetic-short-token\n'],
    ['blank', '   \n\n'],
  ])('does not replace a token file that is %s', async (_label, contents) => {
    await mkdir(tokenDirectory(), { recursive: true });
    await writeFile(tokenFile(), contents);

    const failure = await (await load()).readOrCreateToken().catch((error: Error) => error);

    expect((failure as Error).message).toContain('Invalid daemon token');
    expect((failure as Error).message).toContain('delete it to create a new token');
    expect((failure as Error).message).not.toContain(home);
    expect(await readFile(tokenFile(), 'utf8')).toBe(contents);
    expect(await readdir(tokenDirectory())).toEqual(['token']);
  });

  it('does not replace something that is not a file', async () => {
    await mkdir(tokenFile(), { recursive: true });

    await expect((await load()).readOrCreateToken()).rejects.toThrow('Could not read the daemon token (EISDIR)');
    expect((await stat(tokenFile())).isDirectory()).toBe(true);
  });

  /**
   * Fails the test instead of hanging the run when a read never finishes. An
   * open of a FIFO with no writer blocks a libuv worker thread, so `release`
   * is called afterwards to let that thread go.
   */
  async function withinTwoSeconds<T>(work: Promise<T>, release: () => void = () => undefined): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the token read did not finish within 2 s')), 2_000);
    });
    let settled = false;
    const done = work.then(() => { settled = true; }, () => { settled = true; });
    try {
      return await Promise.race([work, timedOut]);
    } finally {
      clearTimeout(timer);
      // The reader may not have reached its open yet when release first
      // runs, so keep trying for a while rather than once.
      for (let attempt = 0; attempt < 100 && !settled; attempt += 1) {
        release();
        await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 20))]);
      }
    }
  }

  it.skipIf(!posix)('does not read a FIFO, and leaves it as it is', async () => {
    await mkdir(tokenDirectory(), { recursive: true });
    execFileSync('mkfifo', ['-m', '600', tokenFile()]);
    // A writer that opens and closes at once ends a blocked open with an
    // empty read, so a reader that waited is let go.
    const releaseBlockedReader = () => {
      try {
        closeSync(openSync(tokenFile(), fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
      } catch {
        // ENXIO: nothing is waiting to read.
      }
    };

    const failure = await withinTwoSeconds(
      (await load()).readOrCreateToken().catch((error: Error) => error),
      releaseBlockedReader,
    );

    expect((failure as Error).message).toBe(DAEMON_TOKEN_NOT_A_FILE_TEXT);
    expect((await lstat(tokenFile())).isFIFO()).toBe(true);
    expect(await readdir(tokenDirectory())).toEqual(['token']);
  });

  it.skipIf(!posix)('does not read a device through a link, and leaves the link as it is', async () => {
    await mkdir(tokenDirectory(), { recursive: true });
    // `/dev/null` ends at once. `/dev/zero` never does, and is refused by the
    // same check before any byte is read.
    await symlink('/dev/null', tokenFile());

    const failure = await withinTwoSeconds((await load()).readOrCreateToken().catch((error: Error) => error));

    expect((failure as Error).message).toBe(DAEMON_TOKEN_NOT_A_FILE_TEXT);
    expect(await readlink(tokenFile())).toBe('/dev/null');
    expect(await readdir(tokenDirectory())).toEqual(['token']);
  });

  it.skipIf(!posix)('does not read a socket, and leaves it as it is', async () => {
    await mkdir(tokenDirectory(), { recursive: true });
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(tokenFile(), resolve);
    });

    try {
      const failure = await withinTwoSeconds((await load()).readOrCreateToken().catch((error: Error) => error));

      expect((failure as Error).message).toBe(DAEMON_TOKEN_NOT_A_FILE_TEXT);
      expect((await lstat(tokenFile())).isSocket()).toBe(true);
      expect(await readdir(tokenDirectory())).toEqual(['token']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reads a token file up to 4,096 bytes, and no larger one', async () => {
    const token = 'd'.repeat(64);
    await mkdir(tokenDirectory(), { recursive: true });
    const atLimit = `${token}${' '.repeat(4_096 - token.length - 1)}\n`;
    expect(Buffer.byteLength(atLimit)).toBe(4_096);
    await writeFile(tokenFile(), atLimit, { mode: 0o600 });

    expect(await (await load()).readOrCreateToken()).toBe(token);

    const overLimit = `${token}${' '.repeat(4_096 - token.length)}\n`;
    expect(Buffer.byteLength(overLimit)).toBe(4_097);
    await writeFile(tokenFile(), overLimit, { mode: 0o600 });

    const failure = await (await load()).readOrCreateToken().catch((error: Error) => error);

    expect((failure as Error).message).toContain('larger than a daemon token');
    expect((failure as Error).message).toContain('delete it to create a new token');
    expect((failure as Error).message).not.toContain(home);
    expect(await readFile(tokenFile(), 'utf8')).toBe(overLimit);
    expect(await readdir(tokenDirectory())).toEqual(['token']);
  });

  it.skipIf(!posix)('reads a token through a link, and says so when the link points at nothing', async () => {
    const elsewhere = path.join(home, 'kept-elsewhere');
    await mkdir(tokenDirectory(), { recursive: true });
    await symlink(elsewhere, tokenFile());

    const failure = await (await load()).readOrCreateToken().catch((error: Error) => error);

    expect((failure as Error).message).toContain('a symbolic link that points at nothing');
    expect((failure as Error).message).not.toContain(home);
    // Nothing was written through the link, and the link is still there.
    await expect(stat(elsewhere)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(tokenDirectory())).toEqual(['token']);

    const token = 'c'.repeat(64);
    await writeFile(elsewhere, `${token}\n`, { mode: 0o600 });
    expect(await (await load()).readOrCreateToken()).toBe(token);
  });

  it.skipIf(!notRoot)('reports a token it could not create, and leaves nothing behind', async () => {
    await mkdir(tokenDirectory(), { recursive: true });
    await chmod(tokenDirectory(), 0o500);

    const failure = await (await load()).readOrCreateToken().catch((error: Error) => error);

    expect((failure as Error).message).toBe('Could not create the daemon token (EACCES)');
    expect((failure as Error).message).not.toContain(home);
    await chmod(tokenDirectory(), 0o700);
    expect(await readdir(tokenDirectory())).toEqual([]);
  });

  it('gives two daemons that start together the same token', async () => {
    const one = await load();
    const two = await load();

    const tokens = await Promise.all([
      one.readOrCreateToken(), two.readOrCreateToken(), one.readOrCreateToken(), two.readOrCreateToken(),
    ]);

    expect(new Set(tokens).size).toBe(1);
    expect((await readFile(tokenFile(), 'utf8')).trim()).toBe(tokens[0]);
    expect(await readdir(tokenDirectory())).toEqual(['token']);
  });
});
