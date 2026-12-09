import fs from "node:fs/promises";
import { tokensPath, bridgeDir } from "./paths.js";
import { randomBytes } from "node:crypto";
import { BridgeStateError, readStateFile } from "./readStateFile.js";
import { atomicWriteFile } from "../../utils/atomicWrite.js";

export interface DeviceRecord {
  token: string;
  clientId: string;
  clientName: string;
  pairedAt: string;
  lastSeenAt: string;
}

interface TokensFile {
  version: 1;
  devices: DeviceRecord[];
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

function isDeviceRecord(value: unknown): value is DeviceRecord {
  if (typeof value !== "object" || value === null) return false;
  const device = value as Partial<DeviceRecord>;
  return typeof device.token === "string"
    && typeof device.clientId === "string"
    && typeof device.clientName === "string"
    && typeof device.pairedAt === "string"
    && typeof device.lastSeenAt === "string";
}

export class TokenStore {
  private mutationQueue: Promise<void> = Promise.resolve();

  async load(): Promise<TokensFile> {
    const contents = await readStateFile(tokensPath, "bridge device store");
    if (contents === null) return { version: 1, devices: [] };

    try {
      const file: Partial<TokensFile> = JSON.parse(contents);
      if (file?.version === 1 && Array.isArray(file.devices) && file.devices.every(isDeviceRecord)) {
        return file as TokensFile;
      }
    } catch {
      // Parser diagnostics can include credential contents.
    }
    throw new BridgeStateError(DEVICE_STORE_INVALID_MESSAGE);
  }

  async list(): Promise<DeviceRecord[]> {
    return (await this.load()).devices.slice();
  }

  async issue(clientId: string, clientName: string): Promise<DeviceRecord> {
    return this.mutate((file) => {
      const rec: DeviceRecord = {
        token: randomBytes(32).toString("hex"),
        clientId,
        clientName,
        pairedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      };
      file.devices.push(rec);
      return { result: rec, dirty: true };
    });
  }

  async revoke(token: string): Promise<boolean> {
    return this.mutate((file) => {
      const before = file.devices.length;
      file.devices = file.devices.filter(d => d.token !== token);
      return { result: file.devices.length !== before, dirty: file.devices.length !== before };
    });
  }

  async touch(token: string): Promise<void> {
    await this.mutate((file) => {
      const rec = file.devices.find(d => d.token === token);
      if (!rec) return { result: undefined, dirty: false };
      rec.lastSeenAt = new Date().toISOString();
      return { result: undefined, dirty: true };
    });
  }

  async validate(token: string): Promise<DeviceRecord | null> {
    const file = await this.load();
    return file.devices.find(d => d.token === token) ?? null;
  }

  private async mutate<T>(
    fn: (file: TokensFile) => { result: T; dirty: boolean } | Promise<{ result: T; dirty: boolean }>
  ): Promise<T> {
    let result: T;
    const next = this.mutationQueue.then(async () => {
      const file = await this.load();
      const mutation = await fn(file);
      result = mutation.result;
      if (mutation.dirty) await this.write(file);
    });
    this.mutationQueue = next.catch(() => {});
    await next;
    return result!;
  }

  private async write(file: TokensFile) {
    try {
      await fs.mkdir(bridgeDir, { recursive: true, mode: 0o700 });
      // Synced temp-plus-rename preserves the previous device list on failure.
      await atomicWriteFile(tokensPath, JSON.stringify(file, null, 2), { mode: 0o600 });
    } catch (error) {
      throw new BridgeStateError("Could not write bridge device store", error);
    }
  }
}
