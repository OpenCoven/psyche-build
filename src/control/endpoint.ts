import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * The canonical control endpoint for a project.
 *
 * Every owner binds one control socket derived purely from its canonical
 * project root, so a client that knows the root can always find the owner
 * without a discovery port. The hash keeps the filesystem path short and
 * opaque while staying deterministic across processes.
 */
export function controlEndpointForProject(canonicalProjectRoot: string): string {
  const id = createHash('sha256').update(canonicalProjectRoot).digest('hex').slice(0, 20);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\psyche-control-${id}`
    : path.join(homedir(), '.psyche', 'runtime', 'sockets', `${id}.sock`);
}

/** The directory that must exist (mode 0700) before binding a socket endpoint. */
export function controlEndpointParent(endpoint: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  return path.dirname(endpoint);
}

function errnoName(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : undefined;
}

/**
 * Make sure the directory a control socket is about to be bound in keeps
 * other users away from it, before the socket exists.
 *
 * A socket is created with whatever the umask leaves and is restricted a
 * moment later. In the product's own directory, which is 0700, the directory
 * covers that moment and stops another user from replacing the socket
 * afterwards. A directory the caller chose covers only the replacing: other
 * users who can enter it may connect in that moment. Either way it must be a
 * real directory, not a link, owned by this user.
 *
 * `ownedByProduct` says the directory is the product's own runtime directory
 * (see `controlEndpointForProject`). That one is tightened to 0700. A
 * directory the caller chose is only checked: it is refused if group or
 * others can write to it, and its mode is never changed here, because it may
 * be a project directory or one shared for a reason.
 *
 * The error names no path. It is thrown, never repaired around.
 */
export async function secureControlEndpointParent(
  endpoint: string,
  options: { ownedByProduct: boolean },
): Promise<void> {
  const parent = controlEndpointParent(endpoint);
  if (!parent) return;
  const refuse = (reason: string): never => {
    throw new Error(`Could not secure the control socket directory (${reason})`);
  };
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const info = await lstat(parent);
    if (info.isSymbolicLink()) refuse('a symbolic link');
    if (!info.isDirectory()) refuse('not a directory');
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) refuse('not owned by this user');
    if (options.ownedByProduct) {
      if ((info.mode & 0o077) !== 0) await chmod(parent, 0o700);
    } else if ((info.mode & 0o022) !== 0) {
      refuse('writable by other users');
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Could not secure the control socket directory')) {
      throw error;
    }
    refuse(errnoName(error) ?? 'unknown error');
  }
}
