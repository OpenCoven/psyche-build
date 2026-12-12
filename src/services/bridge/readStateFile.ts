import fs from "node:fs/promises";

/**
 * An errno name such as `EACCES`, or nothing.
 *
 * Only the name is kept from a file-system error: its message carries the
 * path, and these errors are shown to the host's user and written to its log.
 */
export function errnoName(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : undefined;
}

/**
 * The bridge's identity or credential files are in a state it will not work
 * with. Raised instead of repairing anything: a missing key is not replaced,
 * an unreadable device list is not treated as empty.
 *
 * The message is written here, for the host's user. It names the file by its
 * base name and never holds a path or anything read from the file, so it is
 * safe to show in the cockpit and to write to the host log. It is still host
 * text: it is not sent to a client.
 */
export class BridgeStateError extends Error {
  readonly code?: string;
  constructor(message: string, cause?: unknown) {
    const code = errnoName(cause);
    super(code ? `${message} (${code})` : message);
    this.name = "BridgeStateError";
    this.code = code;
  }
}

/**
 * Read a file that holds bridge identity or credentials.
 *
 * A missing directory entry is the only empty state, and the only case that
 * returns `null`. A file that exists but cannot be read, or an entry that is
 * not a regular file (a directory, a symbolic link, a FIFO), is an error: the
 * caller must not treat it as "nothing stored yet" and create a replacement.
 */
/**
 * What to show the host's user when a bridge command failed: the message of a
 * `BridgeStateError`, which was written for them and holds no path, or else
 * the given fixed words. Never the text of any other error.
 */
export function bridgeFailureStatus(error: unknown, otherwise: string): string {
  return error instanceof BridgeStateError ? error.message : otherwise;
}

export async function readStateFile(filePath: string, label: string): Promise<string | null> {
  try {
    const entry = await fs.lstat(filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (entry === null) return null;
    if (!entry.isFile()) throw new BridgeStateError(`Could not read ${label} (not a regular file)`);
    return await fs.readFile(filePath, "utf8").catch((error: unknown) => {
      // Removed between the two calls, as another process does when it takes
      // back a certificate whose key it could not place. That is absent.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
  } catch (error) {
    if (error instanceof BridgeStateError) throw error;
    throw new BridgeStateError(`Could not read ${label}`, error);
  }
}

/**
 * Make sure a directory for bridge identity exists and is the owner's alone.
 *
 * `mkdir`'s mode applies only when it creates the directory, so one that
 * already exists with group or other access is tightened to 0700 here. If
 * that cannot be done the caller fails instead of using it. Windows has no
 * mode bits to check; access there is governed by the profile directory.
 */
export async function ensurePrivateDirectory(directory: string, label: string): Promise<void> {
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (process.platform === "win32") return;
    const entry = await fs.stat(directory);
    if (!entry.isDirectory()) throw new Error("Expected a directory");
    if ((entry.mode & 0o077) !== 0) await fs.chmod(directory, 0o700);
  } catch (error) {
    throw new BridgeStateError(`Could not secure ${label}`, error);
  }
}
