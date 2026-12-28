import { randomBytes } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { psycheUserConfigDirectory } from '../control/credentialPaths.js';

const TOKEN_DIR = psycheUserConfigDirectory();
const TOKEN_FILE = path.join(TOKEN_DIR, 'token');
const MIN_TOKEN_LENGTH = 32;
/**
 * A token file this daemon writes is 65 bytes. A file over this limit is
 * refused, after reading at most one byte past it.
 */
const MAX_TOKEN_FILE_BYTES = 4_096;
const CREATE_ATTEMPTS = 3;
/**
 * Opening a FIFO that has no writer waits for one, forever. Without blocking,
 * the open returns at once and the type check on the handle refuses it.
 * Without `O_NOCTTY`, opening a terminal device could make it the process's
 * controlling terminal. Regular files read the same with both. Neither flag
 * exists on Windows, where Node leaves them undefined.
 */
const READ_FLAGS = fsConstants.O_RDONLY
  | (fsConstants.O_NONBLOCK ?? 0)
  | (fsConstants.O_NOCTTY ?? 0);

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
  let contents: string;
  try {
    contents = await readTokenFile();
  } catch (error) {
    if (error instanceof TokenFileRefusal) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not read the daemon token (${errnoName(error)})`);
  }
  const token = contents.trim();
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(DAEMON_TOKEN_INVALID_MESSAGE);
  return token;
}

class TokenFileRefusal extends Error {}

function refuseUnlessRegular(entry: Stats): void {
  // The message a plain read of a directory has always given.
  if (entry.isDirectory()) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
  if (!entry.isFile()) throw new TokenFileRefusal(DAEMON_TOKEN_NOT_A_FILE_MESSAGE);
}

async function readTokenFile(): Promise<string> {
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
    return buffer.subarray(0, filled).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Write the token under a temporary name and hard-link it into place. A link
 * fails if the name is taken, so a token another process has just created is
 * never replaced, and a reader never sees half a file.
 */
async function createToken(): Promise<string | null> {
  const token = randomBytes(32).toString('hex');
  const temporary = `${TOKEN_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await mkdir(TOKEN_DIR, { recursive: true, mode: 0o700 });
    // Flushed before it is linked: a power loss must not leave an empty file
    // under the token's name, which would then need deleting by hand.
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(token + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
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

export function tokenFilePath(): string {
  return TOKEN_FILE;
}
