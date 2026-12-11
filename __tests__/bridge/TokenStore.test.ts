import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let tmpHome: string;

vi.mock("../../src/services/bridge/paths", async () => {
  // Lazy resolve — tmpHome is set in beforeEach below.
  return {
    get bridgeDir() { return path.join(tmpHome, ".psyche", "bridge"); },
    get tokensPath() { return path.join(tmpHome, ".psyche", "bridge", "devices.json"); },
    get certPath() { return path.join(tmpHome, ".psyche", "bridge", "cert.pem"); },
    get keyPath() { return path.join(tmpHome, ".psyche", "bridge", "key.pem"); },
  };
});

describe("TokenStore", () => {
  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "psyche-tokens-"));
  });
  afterEach(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("issues a token and validates it", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const store = new TokenStore();
    const rec = await store.issue("ios-1", "iPad");
    expect(rec.token).toMatch(/^[0-9a-f]{64}$/);
    const found = await store.validate(rec.token);
    expect(found?.clientName).toBe("iPad");
  });

  it("revokes a token", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const store = new TokenStore();
    const rec = await store.issue("ios-1", "iPad");
    expect(await store.revoke(rec.device.verifier)).toBe(true);
    expect(await store.validate(rec.token)).toBeNull();
    expect(await store.revoke(rec.device.verifier)).toBe(false); // already gone
  });

  it("lists multiple devices and persists across instances", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const a = new TokenStore();
    await a.issue("ios-1", "iPad");
    await a.issue("ios-2", "iPhone");
    expect((await a.list()).length).toBe(2);

    // Fresh instance reads the same file
    const b = new TokenStore();
    expect((await b.list()).length).toBe(2);
  });

  it("touch updates lastSeenAt without changing the device", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const store = new TokenStore();
    const rec = await store.issue("ios-1", "iPad");
    const before = rec.device.lastSeenAt;
    await new Promise(r => setTimeout(r, 10));
    await store.touch(rec.device.verifier);
    const after = await store.validate(rec.token);
    expect(after?.verifier).toBe(rec.device.verifier);
    expect(after?.lastSeenAt).not.toBe(before);
  });

  it("validate returns null for unknown token", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const store = new TokenStore();
    expect(await store.validate("deadbeef")).toBeNull();
  });

  it.each(["{bad json", '{"version":1,"devices":[{}]}'])("rejects corrupt device state and preserves the file", async (contents) => {
    await fs.mkdir(path.join(tmpHome, ".psyche", "bridge"), { recursive: true });
    await fs.writeFile(path.join(tmpHome, ".psyche", "bridge", "devices.json"), contents, "utf8");

    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const store = new TokenStore();

    await expect(store.issue("ios-1", "iPad")).rejects.toThrow("Invalid bridge device store");
    expect(await fs.readFile(path.join(tmpHome, ".psyche", "bridge", "devices.json"), "utf8")).toBe(contents);
  });

  it("rejects unreadable device state without replacing it", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const { tokensPath } = await import("../../src/services/bridge/paths");
    await fs.mkdir(tokensPath, { recursive: true });
    await expect(new TokenStore().issue("ios-1", "iPad")).rejects.toThrow("Could not read bridge device store");
    expect((await fs.stat(tokensPath)).isDirectory()).toBe(true);
  });

  it("keeps committed devices in memory and on disk after a failed write", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const { bridgeDir, tokensPath } = await import("../../src/services/bridge/paths");
    const { setAtomicWriteFaultForRecoveryHarness } = await import("../../src/utils/atomicWrite");
    const store = new TokenStore();
    await store.issue("ios-1", "iPad");
    const prior = await fs.readFile(tokensPath, "utf8");
    const fault = { code: "ENOSPC" as const, afterBytes: 5, matches: (target: string) => target === tokensPath, landed: 0 };
    setAtomicWriteFaultForRecoveryHarness(fault);
    try {
      await expect(store.issue("ios-2", "iPhone")).rejects.toThrow();
    } finally {
      setAtomicWriteFaultForRecoveryHarness(undefined);
    }
    expect(fault.landed).toBe(1);
    expect(await fs.readFile(tokensPath, "utf8")).toBe(prior);
    expect(await fs.readdir(bridgeDir)).toEqual(["devices.json"]);
    expect((await store.list()).map(device => device.clientId)).toEqual(["ios-1"]);
    await store.issue("ios-3", "Mac");
    expect((await new TokenStore().list()).map(device => device.clientId)).toEqual(["ios-1", "ios-3"]);
  });

  it.each([
    ["an empty file", ""],
    ["a list with no version", '{"devices":[]}'],
    ["a later version", '{"version":3,"devices":[]}'],
    ["a list that is not an array", '{"version":1,"devices":{}}'],
    ["JSON that is not an object", "null"],
  ])("does not read %s as an empty device list", async (_label, contents) => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const { bridgeDir, tokensPath } = await import("../../src/services/bridge/paths");
    await fs.mkdir(bridgeDir, { recursive: true });
    await fs.writeFile(tokensPath, contents, "utf8");
    const store = new TokenStore();

    await expect(store.list()).rejects.toThrow("Invalid bridge device store");
    await expect(store.validate("synthetic-token")).rejects.toThrow("Invalid bridge device store");
    await expect(store.revoke("synthetic-token")).rejects.toThrow("Invalid bridge device store");
    await expect(store.touch("synthetic-token")).rejects.toThrow("Invalid bridge device store");
    expect(await fs.readFile(tokensPath, "utf8")).toBe(contents);
    expect(await fs.readdir(bridgeDir)).toEqual(["devices.json"]);
  });

  it("names no path and quotes nothing from the file when it rejects it", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const { bridgeDir, tokensPath } = await import("../../src/services/bridge/paths");
    await fs.mkdir(bridgeDir, { recursive: true });
    await fs.writeFile(tokensPath, '{"version":1,"devices":[{"token":"synthetic-secret-token"', "utf8");

    const error = await new TokenStore().list().then(() => null, (caught: Error) => caught);

    expect(error?.message).toContain("Invalid bridge device store");
    expect(error?.message).not.toContain("synthetic-secret-token");
    expect(error?.message).not.toContain(tmpHome);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps every device through a spell of denied access",
    async () => {
      const { TokenStore } = await import("../../src/services/bridge/TokenStore");
      const { tokensPath } = await import("../../src/services/bridge/paths");
      const store = new TokenStore();
      const device = await store.issue("ios-1", "iPad");
      const before = await fs.readFile(tokensPath, "utf8");

      await fs.chmod(tokensPath, 0o000);
      try {
        await expect(store.validate(device.token)).rejects.toThrow("Could not read bridge device store (EACCES)");
        await expect(store.issue("ios-2", "iPhone")).rejects.toThrow("Could not read bridge device store (EACCES)");
      } finally {
        await fs.chmod(tokensPath, 0o600);
      }

      expect(await fs.readFile(tokensPath, "utf8")).toBe(before);
      expect((await store.validate(device.token))?.clientId).toBe("ios-1");
    },
  );

  it("does not treat a device as revoked when the revocation could not be written", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const { tokensPath } = await import("../../src/services/bridge/paths");
    const { setAtomicWriteFaultForRecoveryHarness } = await import("../../src/utils/atomicWrite");
    const store = new TokenStore();
    const device = await store.issue("ios-1", "iPad");
    const fault = { code: "ENOSPC" as const, afterBytes: 5, matches: (target: string) => target === tokensPath, landed: 0 };
    setAtomicWriteFaultForRecoveryHarness(fault);
    try {
      await expect(store.revoke(device.device.verifier)).rejects.toThrow("Could not write bridge device store (ENOSPC)");
    } finally {
      setAtomicWriteFaultForRecoveryHarness(undefined);
    }

    // What this process answers and what a restart would answer are the same:
    // the caller was told the revocation failed, and the device is still paired.
    expect((await store.validate(device.token))?.clientId).toBe("ios-1");
    expect((await new TokenStore().validate(device.token))?.clientId).toBe("ios-1");
    expect(await store.revoke(device.device.verifier)).toBe(true);
    expect(await new TokenStore().validate(device.token)).toBeNull();
  });

  it("honours a revocation made by another process", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const running = new TokenStore();
    const device = await running.issue("ios-1", "iPad");
    expect((await running.validate(device.token))?.clientId).toBe("ios-1");

    // A second store on the same file stands in for a second cockpit.
    expect(await new TokenStore().revoke(device.device.verifier)).toBe(true);

    expect(await running.validate(device.token)).toBeNull();
  });

  it("serializes concurrent writes without dropping devices", async () => {
    const { TokenStore } = await import("../../src/services/bridge/TokenStore");
    const store = new TokenStore();

    const issued = await Promise.all([
      store.issue("ios-1", "iPad"),
      store.issue("ios-2", "iPhone"),
      store.issue("ios-3", "Mac"),
    ]);

    const fresh = new TokenStore();
    const devices = await fresh.list();
    expect(devices.map((d) => d.verifier).sort()).toEqual(issued.map((d) => d.device.verifier).sort());
  });
});
