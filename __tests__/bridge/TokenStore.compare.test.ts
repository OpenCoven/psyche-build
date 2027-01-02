import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * How the device store compares a presented token with the ones it holds.
 *
 * A timing difference cannot be asserted in a test, so what is pinned is the
 * mechanism: the presented token's verifier is compared with every stored
 * one, each through `timingSafeEqual`, and the store's source has no ordinary
 * string comparison of a token or a verifier left.
 * Tokens here are issued by the store under test into a temporary directory.
 */

let tmpHome: string;
const comparisons: Array<[number, number]> = [];

vi.mock("../../src/services/bridge/paths", () => ({
  get bridgeDir() { return path.join(tmpHome, ".psyche", "bridge"); },
  get tokensPath() { return path.join(tmpHome, ".psyche", "bridge", "devices.json"); },
  get certPath() { return path.join(tmpHome, ".psyche", "bridge", "cert.pem"); },
  get keyPath() { return path.join(tmpHome, ".psyche", "bridge", "key.pem"); },
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      comparisons.push([a.byteLength, b.byteLength]);
      return actual.timingSafeEqual(a, b);
    },
  };
});

async function storeWithThreeDevices() {
  const { TokenStore } = await import("../../src/services/bridge/TokenStore");
  const store = new TokenStore();
  const devices = [
    await store.issue("ios-1", "one"),
    await store.issue("ios-2", "two"),
    await store.issue("ios-3", "three"),
  ];
  comparisons.length = 0;
  return { store, devices };
}

describe("TokenStore token comparison", () => {
  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "psyche-tokens-cmp-"));
  });
  afterEach(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("compares a presented token with every stored one, whichever one matches", async () => {
    const { store, devices } = await storeWithThreeDevices();

    for (const presented of [devices[0].token, devices[2].token, "f".repeat(64)]) {
      comparisons.length = 0;
      await store.validate(presented);
      // No stop at the first match, and none skipped.
      expect(comparisons).toHaveLength(3);
    }
  });

  it("compares digests of one length, whatever length the presented token has", async () => {
    const { store, devices } = await storeWithThreeDevices();

    for (const presented of ["", "a", devices[1].token.slice(0, 63), `${devices[1].token}0`, "é".repeat(2000)]) {
      comparisons.length = 0;
      expect(await store.validate(presented)).toBeNull();
      expect(comparisons).toEqual([[32, 32], [32, 32], [32, 32]]);
    }
  });

  it("accepts the exact token only", async () => {
    const { store, devices } = await storeWithThreeDevices();
    const token = devices[1].token;

    expect((await store.validate(token))?.clientName).toBe("two");
    expect(await store.validate(token.toUpperCase())).toBeNull();
    expect(await store.validate(` ${token}`)).toBeNull();
    expect(await store.validate(`${token}\n`)).toBeNull();
    expect(await store.validate(token.slice(0, 32))).toBeNull();
    for (const notAString of [undefined, null, 0, [token], { token }]) {
      expect(await store.validate(notAString as unknown as string)).toBeNull();
    }
  });

  it("tells apart strings that differ only in an unpaired surrogate", async () => {
    // Possible only in a device file written by hand: issued tokens are hex.
    // UTF-8 would turn each of these into the same replacement character.
    const { TokenStore, deviceVerifier } = await import("../../src/services/bridge/TokenStore");
    const tail = "synthetic-token-with-an-odd-first-character";
    const stored = `\ufffd${tail}`;
    await fs.mkdir(path.join(tmpHome, ".psyche", "bridge"), { recursive: true });
    await fs.writeFile(path.join(tmpHome, ".psyche", "bridge", "devices.json"), JSON.stringify({
      version: 1,
      devices: [{ token: stored, clientId: "c", clientName: "odd", pairedAt: "x", lastSeenAt: "x" }],
    }));
    const store = new TokenStore();

    expect((await store.validate(stored))?.clientName).toBe("odd");
    expect(await store.validate(`\ud800${tail}`)).toBeNull();
    expect(await store.validate(`\udfff${tail}`)).toBeNull();
    expect(await store.revoke(deviceVerifier(`\ud800${tail}`))).toBe(false);
  });

  it("treats two records with one token as before: the first is found, both are revoked", async () => {
    const { TokenStore, deviceVerifier } = await import("../../src/services/bridge/TokenStore");
    const token = "synthetic-token-written-twice-by-hand-0001";
    const record = (clientName: string) => ({ token, clientId: "c", clientName, pairedAt: "x", lastSeenAt: "x" });
    await fs.mkdir(path.join(tmpHome, ".psyche", "bridge"), { recursive: true });
    await fs.writeFile(path.join(tmpHome, ".psyche", "bridge", "devices.json"), JSON.stringify({
      version: 1,
      devices: [record("first"), record("second")],
    }));
    const store = new TokenStore();

    expect((await store.validate(token))?.clientName).toBe("first");
    await store.touch(deviceVerifier(token));
    const [first, second] = await store.list();
    expect(first.lastSeenAt).not.toBe("x");
    expect(second.lastSeenAt).toBe("x");
    expect(await store.revoke(deviceVerifier(token))).toBe(true);
    expect(await store.list()).toEqual([]);
  });

  it("finds the device to touch and to revoke the same way", async () => {
    const { store, devices } = await storeWithThreeDevices();

    const { deviceVerifier } = await import("../../src/services/bridge/TokenStore");
    await store.touch(devices[1].device.verifier);
    expect(comparisons).toHaveLength(3);
    comparisons.length = 0;
    expect(await store.revoke(devices[1].device.verifier)).toBe(true);
    expect(comparisons).toHaveLength(3);

    expect((await store.list()).map((d) => d.clientName)).toEqual(["one", "three"]);
    expect(await store.revoke(deviceVerifier(`${devices[0].token}0`))).toBe(false);
    // Nor by the token itself, which names no device.
    expect(await store.revoke(devices[0].token)).toBe(false);
    expect(await store.list()).toHaveLength(2);
  });

  it("has no ordinary string comparison of a token or a verifier in its source", () => {
    const source = readFileSync(new URL("../../src/services/bridge/TokenStore.ts", import.meta.url), "utf8")
      // A shape check asks for a type, not a value.
      .replace(/typeof [\w.]+ [!=]== "string"/g, "");
    expect(source.match(/\b(token|verifier)\s*[!=]==?|[!=]==?\s*(\w+\.)?(token|verifier)\b/g) ?? []).toEqual([]);
  });
});
