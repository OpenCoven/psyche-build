import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { psycheUserConfigDirectory } from '../control/credentialPaths.js';

const TOKEN_DIR = psycheUserConfigDirectory();
const TOKEN_FILE = path.join(TOKEN_DIR, 'token');
const MIN_TOKEN_LENGTH = 32;
const CREATE_ATTEMPTS = 3;

export const DAEMON_TOKEN_INVALID_MESSAGE =
  'Invalid daemon token: the token file is too short to be a token and was left as it is. '
  + 'Restore it, or delete it to create a new token; clients read the token from that file.';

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
  throw new Error('Could not create the daemon token (EEXIST)');
}

async function readToken(): Promise<string | null> {
  let contents: string;
  try {
    contents = await readFile(TOKEN_FILE, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not read the daemon token (${errnoName(error)})`);
  }
  const token = contents.trim();
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(DAEMON_TOKEN_INVALID_MESSAGE);
  return token;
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
    await writeFile(temporary, token + '\n', { mode: 0o600, flag: 'wx' });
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
