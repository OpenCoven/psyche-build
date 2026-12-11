import fs from "node:fs/promises";
import { tokensPath, bridgeDir } from "./paths.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BridgeStateError, readStateFile } from "./readStateFile.js";
import { atomicWriteFile } from "../../utils/atomicWrite.js";

/**
 * A paired device as the host knows it. `verifier` is what the file holds in
 * place of the device's token, and it is the device's name on the host: what
 * the device list shows a device by and what it is revoked by. It is not a
 * credential. Presenting it authenticates nobody.
 */
export interface DeviceRecord {
  verifier: string;
  clientId: string;
  clientName: string;
  pairedAt: string;
  lastSeenAt: string;
}

/**
 * The one moment a token exists on the host outside the frame that carries
 * it: between issuing it and sending it to the device that paired.
 */
export interface IssuedDevice {
  token: string;
  device: DeviceRecord;
}

/** What `migrate` did. `failure` is a write that did not go through; the old file is then still there. */
export interface MigrationOutcome {
  migrated: number;
  failure: BridgeStateError | null;
}

interface DevicesFile {
  version: 2;
  devices: DeviceRecord[];
}

/** What `load` read: the list as it is now kept, and how many records the file still holds as tokens. */
interface LoadedDevices {
  file: DevicesFile;
  legacy: number;
}

/**
 * The device file is the list of credentials the bridge accepts. A file that
 * is there but cannot be read as that list is an error, never an empty list:
 * treating it as empty would let the next pairing rewrite it and revoke every
 * device without anyone having asked.
 */
export const DEVICE_STORE_INVALID_MESSAGE =
  "Invalid bridge device store: devices.json is not a device list and was left as it is. "
  + "Restore it, or move it aside to start with no paired devices.";

const VERIFIER_SHAPE = /^[0-9a-f]{64}$/;

/**
 * What the file holds for a device in place of its token.
 *
 * A plain hash is enough: the token is 256 random bits, so there is nothing
 * to guess and a slow or salted function would buy nothing. The prefix keeps
 * this hash apart from every other use of SHA-256 on a token.
 *
 * Over UTF-16 code units, not UTF-8: encoding as UTF-8 turns every unpaired
 * surrogate into the same replacement character, so two different strings
 * would share a verifier where `===` told them apart.
 */
export function deviceVerifier(token: string): string {
  return createHash("sha256")
    .update("psyche-bridge-device-verifier\0")
    .update(Buffer.from(token, "utf16le"))
    .digest("hex");
}

/**
 * One record of the file, in the form now kept.
 *
 * A record is read by its own shape and not by the file's version: a build
 * from before this form, run again later, appends a record with a token to a
 * file it otherwise leaves alone. A record with a token and no verifier is
 * such a record. One with both, or with neither, is not a device record.
 */
function readRecord(value: unknown): { device: DeviceRecord; legacy: boolean } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const { clientId, clientName, pairedAt, lastSeenAt } = record;
  if (typeof clientId !== "string"
    || typeof clientName !== "string"
    || typeof pairedAt !== "string"
    || typeof lastSeenAt !== "string") return null;
  const hasToken = "token" in record;
  const hasVerifier = "verifier" in record;
  if (hasToken === hasVerifier) return null;
  let verifier: string;
  if (hasToken) {
    if (typeof record.token !== "string") return null;
    verifier = deviceVerifier(record.token);
  } else {
    if (typeof record.verifier !== "string" || !VERIFIER_SHAPE.test(record.verifier)) return null;
    verifier = record.verifier;
  }
  // Built anew, so that nothing else a record held is carried into a write.
  return { device: { verifier, clientId, clientName, pairedAt, lastSeenAt }, legacy: hasToken };
}

/**
 * The devices whose stored verifier is the one given.
 *
 * `timingSafeEqual` always gets two buffers of one length, so the length of
 * what was presented decides nothing. Every record is compared and none ends
 * the scan early, so the time taken does not say which record matched. It
 * still grows with the number of paired devices.
 */
function devicesWithVerifier(devices: readonly DeviceRecord[], verifier: unknown): DeviceRecord[] {
  if (typeof verifier !== "string" || !VERIFIER_SHAPE.test(verifier)) return [];
  const wanted = Buffer.from(verifier, "hex");
  const matching: DeviceRecord[] = [];
  for (const device of devices) {
    if (timingSafeEqual(Buffer.from(device.verifier, "hex"), wanted)) matching.push(device);
  }
  return matching;
}

export class TokenStore {
  private mutationQueue: Promise<void> = Promise.resolve();
  private failedMigration: BridgeStateError | null = null;

  /**
   * The migration write that failed, until a write has gone through. While it
   * is set, the file still holds at least one token as it was issued.
   */
  get migrationFailure(): BridgeStateError | null {
    return this.failedMigration;
  }

  private async load(): Promise<LoadedDevices> {
    const contents = await readStateFile(tokensPath, "bridge device store");
    if (contents === null) return { file: { version: 2, devices: [] }, legacy: 0 };

    try {
      const parsed: unknown = JSON.parse(contents);
      const file = parsed as { version?: unknown; devices?: unknown } | null;
      if (file !== null && typeof file === "object"
        && (file.version === 1 || file.version === 2)
        && Array.isArray(file.devices)) {
        const records = file.devices.map(readRecord);
        // All of it or none: a file is never taken in part.
        if (records.every((record) => record !== null)) {
          return {
            file: { version: 2, devices: records.map((record) => record!.device) },
            legacy: records.filter((record) => record!.legacy).length,
          };
        }
      }
    } catch {
      // Parser diagnostics can include credential contents.
    }
    throw new BridgeStateError(DEVICE_STORE_INVALID_MESSAGE);
  }

  async list(): Promise<DeviceRecord[]> {
    return (await this.load()).file.devices;
  }

  /**
   * Replace every token the file still holds with its verifier, in one write.
   * No copy of the old file is kept: a backup with the tokens in it would
   * undo the change.
   *
   * A file that cannot be read as a device list throws, as every other call
   * does. A write that fails does not: the old file is still there and whole,
   * each device still authenticates against a verifier computed when the file
   * is read, and the next write of any kind migrates. The failure is returned
   * and kept in `migrationFailure` for whoever has to tell the user.
   */
  async migrate(): Promise<MigrationOutcome> {
    let outcome: MigrationOutcome = { migrated: 0, failure: null };
    // In the queue with every other write, so a pairing made meanwhile is kept.
    const next = this.mutationQueue.then(async () => {
      const { file, legacy } = await this.load();
      if (legacy === 0) {
        // Nothing left to migrate, whoever wrote it: an old failure is over.
        this.failedMigration = null;
        return;
      }
      try {
        await this.write(file);
        outcome = { migrated: legacy, failure: null };
      } catch (error) {
        const failure = error as BridgeStateError;
        this.failedMigration = failure;
        outcome = { migrated: 0, failure };
      }
    });
    this.mutationQueue = next.catch(() => {});
    await next;
    return outcome;
  }

  async issue(clientId: string, clientName: string): Promise<IssuedDevice> {
    return this.mutate((file) => {
      const token = randomBytes(32).toString("hex");
      const device: DeviceRecord = {
        verifier: deviceVerifier(token),
        clientId,
        clientName,
        pairedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      };
      file.devices.push(device);
      return { result: { token, device: { ...device } }, dirty: true };
    });
  }

  /** Remove the device with this verifier. A token given here matches nothing. */
  async revoke(verifier: string): Promise<boolean> {
    return this.mutate((file) => {
      const revoked = new Set(devicesWithVerifier(file.devices, verifier));
      file.devices = file.devices.filter((device) => !revoked.has(device));
      return { result: revoked.size > 0, dirty: revoked.size > 0 };
    });
  }

  async touch(verifier: string): Promise<void> {
    await this.mutate((file) => {
      const [rec] = devicesWithVerifier(file.devices, verifier);
      if (!rec) return { result: undefined, dirty: false };
      rec.lastSeenAt = new Date().toISOString();
      return { result: undefined, dirty: true };
    });
  }

  /**
   * The device a presented token belongs to. The token is hashed and the
   * result compared with every stored verifier, so a verifier read from the
   * file and presented here is hashed like anything else and matches nothing.
   */
  async validate(token: string): Promise<DeviceRecord | null> {
    if (typeof token !== "string") return null;
    const { file } = await this.load();
    return devicesWithVerifier(file.devices, deviceVerifier(token))[0] ?? null;
  }

  private async mutate<T>(
    fn: (file: DevicesFile) => { result: T; dirty: boolean } | Promise<{ result: T; dirty: boolean }>
  ): Promise<T> {
    let result: T;
    const next = this.mutationQueue.then(async () => {
      const { file } = await this.load();
      const mutation = await fn(file);
      result = mutation.result;
      if (mutation.dirty) await this.write(file);
    });
    this.mutationQueue = next.catch(() => {});
    await next;
    return result!;
  }

  /**
   * Always the whole list in the form now kept, so any write migrates what
   * was left. Throws nothing but a `BridgeStateError`.
   */
  private async write(file: DevicesFile) {
    try {
      await fs.mkdir(bridgeDir, { recursive: true, mode: 0o700 });
      // Synced temp-plus-rename preserves the previous device list on failure.
      await atomicWriteFile(tokensPath, JSON.stringify(file, null, 2), { mode: 0o600 });
    } catch (error) {
      throw new BridgeStateError("Could not write bridge device store", error);
    }
    this.failedMigration = null;
  }
}
