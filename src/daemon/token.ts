import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type BigIntStats, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { psycheUserConfigDirectory } from '../control/credentialPaths.js';

const TOKEN_DIR = psycheUserConfigDirectory();
const TOKEN_FILE = path.join(TOKEN_DIR, 'token');
const MIN_TOKEN_LENGTH = 32;
/**
 * A token file this daemon writes is 65 bytes. A file over this limit is
 * refused, after reading at most one byte past it.
 */
const MAX_TOKEN_FILE_BYTES = 4096;
const CREATE_ATTEMPTS = 3;
/**
 * Opening a FIFO that has no writer waits for one, forever. Without blocking,
 * the open returns at once and the type check on the handle refuses it.
 * Without `O_NOCTTY`, opening a terminal device could make it the process's
 * controlling terminal. Regular files read the same with both. Neither flag
 * exists on Windows, where Node leaves them undefined.
 */
const READ_FLAGS = constants.O_RDONLY
  | (constants.O_NONBLOCK ?? 0)
  | (constants.O_NOCTTY ?? 0);

export const DAEMON_TOKEN_INVALID_MESSAGE =
  'Invalid daemon token: the token file is too short to be a token and was left as it is. '
  + 'Restore it, or delete it to create a new token; clients read the token from that file.';

export const DAEMON_TOKEN_TOO_LARGE_MESSAGE =
  'Invalid daemon token: the token file is larger than a daemon token can be, and was left as it is. '
  + 'Restore it, or delete it to create a new token; clients read the token from that file.';

export const DAEMON_TOKEN_NOT_A_FILE_MESSAGE =
  'Could not read the daemon token: the token file is not a regular file, and was left as it is. '
  + 'Restore the token file, or delete what is there to create a new token.';

export const DAEMON_TOKEN_DANGLING_LINK_MESSAGE =
  'Could not read the daemon token: the token file is a symbolic link that points at nothing, and was left as it is. '
  + 'Restore what it points at, or delete the link to create a new token.';

export const DAEMON_TOKEN_LINK_MESSAGE =
  'Could not rotate the daemon token: the token file is a symbolic link, and nothing is written through a link. '
  + 'Put the file itself there, or delete the link, then rotate again.';

export const DAEMON_TOKEN_ROTATE_NOT_A_FILE_MESSAGE =
  'Could not rotate the daemon token: what is under the token file\'s name is not a file, and was left as it is.';

function errnoName(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : 'unknown error';
}

/**
 * The loopback daemon's token, created the first time it is asked for.
 *
 * A file that is not there is the only thing read as "no token yet". A file
 * that cannot be read, or that is too short to be a token, is an error and is
 * left as it is: writing a new token over it would lock out every client that
 * holds the old one, without anyone having asked for that.
 *
 * Errors name no path.
 */
export async function readOrCreateToken(): Promise<string> {
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt += 1) {
    const existing = await readToken();
    if (existing !== null) return existing;
    const created = await createToken();
    if (created !== null) return created;
    // Another process created it first: read that one.
  }
  // The name is taken, yet there is nothing to read behind it.
  const entry = await lstat(TOKEN_FILE).catch(() => null);
  if (entry?.isSymbolicLink()) throw new Error(DAEMON_TOKEN_DANGLING_LINK_MESSAGE);
  throw new Error('Could not create the daemon token (EEXIST)');
}

/**
 * A link is followed, as before: a token kept elsewhere and linked here still
 * works. What the name finally opens must be a regular file, checked on the
 * open handle so nothing can be swapped in between, and at most one byte past
 * the limit is read, so a large file is refused without being read through.
 */
async function readToken(): Promise<string | null> {
  let contents: Buffer;
  try {
    contents = await readTokenFile();
  } catch (error) {
    if (error instanceof TokenFileRefusal) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not read the daemon token (${errnoName(error)})`);
  }
  // The same two bounds a running daemon applies, so that a daemon never
  // starts with a token file it will then refuse to authenticate anyone with:
  // `readTokenFile` refuses a file over the size limit, and this a short one.
  const token = tokenIn(contents);
  if (token === null) throw new Error(DAEMON_TOKEN_INVALID_MESSAGE);
  return token;
}

class TokenFileRefusal extends Error {}

function refuseUnlessRegular(entry: Stats): void {
  // The message a plain read of a directory has always given.
  if (entry.isDirectory()) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
  if (!entry.isFile()) throw new TokenFileRefusal(DAEMON_TOKEN_NOT_A_FILE_MESSAGE);
}

async function readTokenFile(): Promise<Buffer> {
  // Checked before the open as well, so a device is refused without being
  // opened: opening some devices does something. The check on the handle
  // below is the one that counts, since the name can change in between.
  refuseUnlessRegular(await stat(TOKEN_FILE));
  const handle = await open(TOKEN_FILE, READ_FLAGS);
  try {
    refuseUnlessRegular(await handle.stat());
    const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > MAX_TOKEN_FILE_BYTES) throw new TokenFileRefusal(DAEMON_TOKEN_TOO_LARGE_MESSAGE);
    return buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/** The token a file's bytes hold, or `null` when they are too short to be one. */
function tokenIn(contents: Buffer): string | null {
  const token = contents.toString('utf8').trim();
  return token.length >= MIN_TOKEN_LENGTH ? token : null;
}

/**
 * Write the token under a temporary name and hard-link it into place. A link
 * fails if the name is taken, so a token another process has just created is
 * never replaced, and a reader never sees half a file.
 */
async function createToken(): Promise<string | null> {
  const token = randomBytes(32).toString('hex');
  const temporary = temporaryName();
  try {
    await writeTemporary(temporary, token);
    try {
      await link(temporary, TOKEN_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
    return token;
  } catch (error) {
    throw new Error(`Could not create the daemon token (${errnoName(error)})`);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function temporaryName(): string {
  return `${TOKEN_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

/**
 * Flushed before it is given the token's name: a power loss must not leave an
 * empty file there, which would then need deleting by hand.
 */
async function writeTemporary(temporary: string, token: string): Promise<void> {
  await mkdir(TOKEN_DIR, { recursive: true, mode: 0o700 });
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(token + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replace the token with a new one and return it. The person who runs this is
 * asking for every client to be locked out until it reads the file again.
 *
 * The new token is renamed over the old one, so there is never a moment with
 * two valid tokens, or with half a file. Whatever goes wrong, the old file is
 * left exactly as it was:
 *
 * - a symbolic link is refused, so nothing is written through one;
 * - a file that cannot be read is refused, as starting the daemon refuses it;
 * - a file too short to be a token is replaced, because running this command
 *   is the user acting on it.
 *
 * Errors name no path.
 */
export async function rotateToken(): Promise<string> {
  const entry = await lstat(TOKEN_FILE).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw rotateFailure(error);
  });
  if (entry?.isSymbolicLink()) throw new Error(DAEMON_TOKEN_LINK_MESSAGE);
  if (entry && !entry.isFile()) throw new Error(DAEMON_TOKEN_ROTATE_NOT_A_FILE_MESSAGE);
  if (entry) {
    try {
      // Read, as a start reads it, so that a file that opens but cannot be
      // read is refused too. What it holds does not matter, and no more than
      // the size limit and one byte is read. Only a regular file is read:
      // anything put there after the check above, such as a named pipe, has
      // the outcome it had before, and a device is never read.
      const handle = await open(TOKEN_FILE, READ_FLAGS | (constants.O_NOFOLLOW ?? 0));
      try {
        if ((await handle.stat()).isFile()) {
          const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
          let filled = 0;
          while (filled < buffer.length) {
            const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
            if (bytesRead === 0) break;
            filled += bytesRead;
          }
        }
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw rotateFailure(error);
    }
  }

  const token = randomBytes(32).toString('hex');
  const temporary = temporaryName();
  try {
    await writeTemporary(temporary, token);
    await rename(temporary, TOKEN_FILE);
  } catch (error) {
    throw rotateFailure(error);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  await flushDirectory();
  return token;
}

function rotateFailure(error: unknown): Error {
  return new Error(`Could not rotate the daemon token (${errnoName(error)})`);
}

/** So that a power loss does not bring the old token back. Not every platform can. */
async function flushDirectory(): Promise<void> {
  const handle = await open(TOKEN_DIR, constants.O_RDONLY).catch(() => null);
  if (!handle) return;
  try {
    await handle.sync();
  } catch {
    // The rename has happened and the new token is the only one that works.
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * What a token is compared by. Hashed over UTF-16 code units, so two tokens
 * that differ only in an unpaired surrogate do not hash alike.
 */
export function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(Buffer.from(token, 'utf16le')).digest();
}

function identityOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

/**
 * A file read this soon after it last changed is read again next time, even
 * if it looks the same. Some file systems keep times to the second, so a
 * second write of the same size inside that second would otherwise go unseen.
 */
const UNSETTLED_NS = 2_000_000_000n;

function settled(info: BigIntStats, readAtNs: bigint): boolean {
  const changedAtNs = info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs;
  return readAtNs - changedAtNs > UNSETTLED_NS;
}

/**
 * The token file as a running daemon sees it: read again whenever the file
 * changes, and never written.
 *
 * `currentDigest` is synchronous on purpose. It runs before every request, and
 * a check that yielded would let two frames from one connection overtake each
 * other. Its usual cost is one `stat`: the content is read only when the file's
 * identity (device, inode, size, change times) is not the one last seen, or
 * when it was last read within two seconds of its last change.
 *
 * A file that is missing, unreadable, not a file, or too short to be a token
 * gives `null`, and with `null` nothing authenticates. Creating a token here
 * would hand a new credential to whoever deleted the old one.
 */
export class DaemonTokenFile {
  private seen: { identity: string; digest: Buffer | null; settled: boolean } | null = null;

  /** `nowNs` is the wall clock in nanoseconds; a test supplies its own. */
  constructor(private readonly nowNs: () => bigint = () => BigInt(Date.now()) * 1_000_000n) {}

  /** Digest of the token the file holds now, or `null` when it holds none that can be used. */
  currentDigest(): Buffer | null {
    let descriptor: number | undefined;
    try {
      const named = statSync(TOKEN_FILE, { bigint: true, throwIfNoEntry: false });
      if (!named?.isFile()) return this.forget();
      if (this.seen?.settled && this.seen.identity === identityOf(named)) return this.seen.digest;

      // One descriptor for the identity and the content, so they are one file's.
      descriptor = openSync(TOKEN_FILE, READ_FLAGS);
      const before = fstatSync(descriptor, { bigint: true });
      if (!before.isFile()) return this.forget();
      const readAtNs = this.nowNs();
      let digest: Buffer | null = null;
      if (before.size <= BigInt(MAX_TOKEN_FILE_BYTES)) {
        const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
        // The whole file, as its handle reported it: one read may return less
        // on some file systems, and a token cut short would lock every client
        // out. A change while reading is caught by the identity check below.
        const size = Number(before.size);
        let length = 0;
        while (length < size) {
          const read = readSync(descriptor, buffer, length, buffer.length - length, length);
          if (read === 0) break;
          length += read;
        }
        const token = length <= MAX_TOKEN_FILE_BYTES ? tokenIn(buffer.subarray(0, length)) : null;
        if (token !== null) digest = tokenDigest(token);
      }
      // Written to while it was being read: not trusted, and read again next time.
      if (identityOf(fstatSync(descriptor, { bigint: true })) !== identityOf(before)) return this.forget();
      this.seen = { identity: identityOf(before), digest, settled: settled(before, readAtNs) };
      return digest;
    } catch {
      return this.forget();
    } finally {
      if (descriptor !== undefined) {
        try { closeSync(descriptor); } catch { /* nothing to do */ }
      }
    }
  }

  private forget(): null {
    this.seen = null;
    return null;
  }
}

export function tokenFilePath(): string {
  return TOKEN_FILE;
}
