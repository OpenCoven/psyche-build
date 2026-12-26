import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile, symlink } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createControlCredentialStore } from '../src/control/credentials.js';
import { controlEndpointForProject } from '../src/control/endpoint.js';
import { ControlServer } from '../src/control/server.js';

/**
 * The canonical control socket before anyone has authenticated: who can reach
 * it, and how long a peer that says nothing may stay.
 *
 * Every socket here is a real Unix socket in a temporary directory, and the
 * credentials are made for the test in that directory.
 */

const posix = process.platform !== 'win32';
const failChmodFor = new Set<string>();
/** Runs just before an injected failure, while the server is still listening. */
let beforeChmodFails: ((target: string) => Promise<void>) | undefined;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    chmod: async (target: Parameters<typeof actual.chmod>[0], mode: Parameters<typeof actual.chmod>[1]) => {
      if (failChmodFor.has(String(target))) {
        await beforeChmodFails?.(String(target));
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${String(target)}'`), { code: 'EPERM' });
      }
      return actual.chmod(target, mode);
    },
  };
});

let roots: string[] = [];
let servers: ControlServer[] = [];
let sockets: Socket[] = [];

afterEach(async () => {
  failChmodFor.clear();
  beforeChmodFails = undefined;
  vi.restoreAllMocks();
  for (const socket of sockets) socket.destroy();
  sockets = [];
  await Promise.all(servers.map((server) => server.close().catch(() => undefined)));
  servers = [];
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots = [];
});

/** A short path: a Unix socket address has room for about a hundred bytes. */
async function sandbox(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pc-')));
  roots.push(root);
  return root;
}

async function startServer(root: string, endpoint: string, extra: Record<string, unknown> = {}) {
  const project = root;
  const credentials = await createControlCredentialStore({
    projectRoot: project,
    filePath: path.join(root, 'control-credentials.json'),
    stateRoot: path.join(root, '.control-state'),
  });
  const server = await ControlServer.start({
    endpoint,
    projectRoot: project,
    ownerEpoch: 1,
    credentials,
    runtime: {
      submit: async () => ({ status: 'succeeded', value: undefined }),
      snapshot: () => ({
        ownerEpoch: 1, sequence: 0, commands: {}, leases: {}, resources: [],
        capabilityLeases: [], leaseRequests: [], approvals: [], receipts: [],
      }),
      readEvents: () => ({ events: [], nextSequence: 0, gap: false }),
    },
    ...extra,
  } as Parameters<typeof ControlServer.start>[0]);
  servers.push(server);
  return { server, credentials, project };
}

async function connect(endpoint: string) {
  const socket = createConnection(endpoint);
  sockets.push(socket);
  socket.setEncoding('utf8');
  socket.on('error', () => undefined);
  let received = '';
  socket.on('data', (chunk: string) => { received += chunk; });
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  await once(socket, 'connect');
  return {
    socket,
    closed,
    frames: () => received.split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    send: (message: unknown) => socket.write(`${JSON.stringify(message)}\n`),
  };
}

const within = (promise: Promise<void>, ms: number) => Promise.race([
  promise.then(() => 'closed' as const),
  new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), ms)),
]);

describe.skipIf(!posix)('control socket: a peer that does not authenticate', () => {
  it('is closed at the deadline when it sends nothing', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 's.sock');
    await startServer(root, endpoint, { preAuthDeadlineMs: 150 });
    const peer = await connect(endpoint);

    expect(await within(peer.closed, 2000)).toBe('closed');
    expect(peer.frames()).toEqual([
      { version: 1, type: 'error', code: 'auth_timeout', message: 'hello not received in time' },
    ]);
  });

  it('is closed at the deadline when it trickles bytes that never make a frame', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 's.sock');
    await startServer(root, endpoint, { preAuthDeadlineMs: 200 });
    const peer = await connect(endpoint);
    const trickle = setInterval(() => { if (!peer.socket.destroyed) peer.socket.write('{'); }, 20);

    try {
      expect(await within(peer.closed, 2000)).toBe('closed');
    } finally {
      clearInterval(trickle);
    }
    // A byte written as the server closes can cost this peer the error frame,
    // so only its absence of anything else is asserted here. The silent peer
    // above, which writes nothing, pins the frame itself.
    const codes = peer.frames().map((frame) => frame.code);
    expect(codes.length).toBeLessThanOrEqual(1);
    expect(codes.every((code) => code === 'auth_timeout')).toBe(true);
  });

  it('is not given longer by a second connection, and does not take the first one down', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 's.sock');
    const { credentials, project } = await startServer(root, endpoint, { preAuthDeadlineMs: 200 });
    // Fetched before connecting: nothing but the hello stands inside the deadline.
    const operatorToken = await credentials.operatorToken();
    const silent = await connect(endpoint);
    const client = await connect(endpoint);
    client.send({
      version: 1, type: 'hello', requestId: 'hello',
      token: operatorToken, clientName: 'deadline-test', projectRoot: project,
    });

    expect(await within(silent.closed, 2000)).toBe('closed');
    // The authenticated connection outlives the deadline several times over.
    expect(await within(client.closed, 700)).toBe('open');
    expect(client.frames().map((frame) => frame.type)).toEqual(['welcome']);
  });

  it('cannot be given a longer deadline than the default by an option', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 's.sock');

    await expect(startServer(root, endpoint, { preAuthDeadlineMs: 60 * 60_000 }))
      .rejects.toThrow('preAuthDeadlineMs');
    await expect(startServer(root, endpoint, { preAuthDeadlineMs: 0 }))
      .rejects.toThrow('preAuthDeadlineMs');
  });
});

describe.skipIf(!posix)('control socket: who can reach it', () => {
  it('creates its directory and its socket for the owner only', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 'sockets', 's.sock');
    await startServer(root, endpoint);

    expect((await stat(path.dirname(endpoint))).mode & 0o777).toBe(0o700);
    expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
  });

  it('does not start when it cannot restrict the socket, and leaves none behind', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 's.sock');
    failChmodFor.add(endpoint);

    await expect(startServer(root, endpoint)).rejects.toThrow('Could not secure the control socket (EPERM)');

    await expect(stat(endpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    failChmodFor.clear();
    // Nothing is left bound or half-made: the next start works.
    await startServer(root, endpoint);
    expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
  });

  it('closes what it had accepted when it cannot restrict the socket', async () => {
    const root = await sandbox();
    const endpoint = path.join(root, 's.sock');
    failChmodFor.add(endpoint);
    let early: Awaited<ReturnType<typeof connect>> | undefined;
    // The socket is listening and not yet restricted: a peer gets in here.
    beforeChmodFails = async () => { early = await connect(endpoint); };

    await expect(startServer(root, endpoint, { preAuthDeadlineMs: 5000 }))
      .rejects.toThrow('Could not secure the control socket (EPERM)');

    expect(early).toBeDefined();
    // Closed by the failed start, well before the deadline would have.
    expect(await within(early!.closed, 1500)).toBe('closed');
    const refused = createConnection(endpoint);
    sockets.push(refused);
    const [error] = await once(refused, 'error') as [NodeJS.ErrnoException];
    expect(error.code).toBe('ENOENT');
  });

  it("tightens the product's own directory when it starts there", async () => {
    const root = await sandbox();
    const endpoint = controlEndpointForProject(root);
    await mkdir(path.dirname(endpoint), { recursive: true });
    await chmod(path.dirname(endpoint), 0o755);

    await startServer(root, endpoint);

    expect((await stat(path.dirname(endpoint))).mode & 0o777).toBe(0o700);
    expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
  });

  it('does not start in a directory that belongs to another user', async () => {
    const root = await sandbox();
    const directory = path.join(root, 'theirs');
    await mkdir(directory, { mode: 0o700 });
    const owner = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(owner + 1);

    await expect(startServer(root, path.join(directory, 's.sock')))
      .rejects.toThrow('Could not secure the control socket directory (not owned by this user)');

    await expect(stat(path.join(directory, 's.sock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not start in a directory other users can write to, and does not change it', async () => {
    const root = await sandbox();
    const shared = path.join(root, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o777);

    await expect(startServer(root, path.join(shared, 's.sock')))
      .rejects.toThrow('Could not secure the control socket directory');

    expect((await stat(shared)).mode & 0o777).toBe(0o777);
    await expect(stat(path.join(shared, 's.sock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not start when its directory is a link or a file', async () => {
    const root = await sandbox();
    await mkdir(path.join(root, 'real'));
    await symlink(path.join(root, 'real'), path.join(root, 'link'));
    await writeFile(path.join(root, 'file'), '');

    await expect(startServer(root, path.join(root, 'link', 's.sock')))
      .rejects.toThrow('Could not secure the control socket directory (a symbolic link)');
    await expect(startServer(root, path.join(root, 'file', 's.sock')))
      .rejects.toThrow('Could not secure the control socket directory');
  });
});

describe.skipIf(!posix)('control socket directory', () => {
  it("tightens the product's own socket directory and leaves any other alone", async () => {
    const { secureControlEndpointParent } = await import('../src/control/endpoint.js');
    const root = await sandbox();
    const own = path.join(root, 'own');
    const other = path.join(root, 'other');
    await mkdir(own);
    await mkdir(other);
    await chmod(own, 0o755);
    await chmod(other, 0o755);

    await secureControlEndpointParent(path.join(own, 's.sock'), { ownedByProduct: true });
    await secureControlEndpointParent(path.join(other, 's.sock'), { ownedByProduct: false });

    expect((await stat(own)).mode & 0o777).toBe(0o700);
    // A directory the caller chose is checked, never changed.
    expect((await stat(other)).mode & 0o777).toBe(0o755);
  });

  it('refuses its own directory when it cannot tighten it', async () => {
    const { secureControlEndpointParent } = await import('../src/control/endpoint.js');
    const root = await sandbox();
    const own = path.join(root, 'own');
    await mkdir(own);
    await chmod(own, 0o755);
    failChmodFor.add(own);

    await expect(secureControlEndpointParent(path.join(own, 's.sock'), { ownedByProduct: true }))
      .rejects.toThrow('Could not secure the control socket directory (EPERM)');
  });
});
