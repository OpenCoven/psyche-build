import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateTLS } from "../../src/services/bridge/TLSCertificate";
import { certPath, keyPath } from "../../src/services/bridge/paths";

let directory: string;
const isWindows = process.platform === "win32";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

vi.mock("../../src/services/bridge/paths", () => ({
  get bridgeDir() { return directory; },
  get certPath() { return path.join(directory, "cert.pem"); },
  get keyPath() { return path.join(directory, "key.pem"); },
}));

describe("TLS identity on disk", () => {
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "psyche-tls-"));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("bootstraps an absent pair and reuses its fingerprint on reload", async () => {
    const initial = await loadOrCreateTLS();
    const reopened = await loadOrCreateTLS();
    expect(reopened.fingerprint === initial.fingerprint).toBe(true);
    expect(reopened.key === initial.key).toBe(true);
  });

  it.each(["cert", "key"])("preserves the surviving file when %s is missing", async missing => {
    await loadOrCreateTLS();
    const missingPath = missing === "cert" ? certPath : keyPath;
    const retainedPath = missing === "cert" ? keyPath : certPath;
    const original = await fs.readFile(retainedPath, "utf8");
    await fs.unlink(missingPath);
    await expect(loadOrCreateTLS()).rejects.toThrow("Incomplete bridge TLS material");
    expect((await fs.readFile(retainedPath, "utf8")) === original).toBe(true);
    await expect(fs.stat(missingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["cert", "key"])("rejects invalid %s material without replacing it", async invalid => {
    await loadOrCreateTLS();
    const invalidPath = invalid === "cert" ? certPath : keyPath;
    await fs.writeFile(invalidPath, "invalid");
    await expect(loadOrCreateTLS()).rejects.toThrow("Invalid bridge TLS material");
    expect(await fs.readFile(invalidPath, "utf8")).toBe("invalid");
  });

  it("rejects unreadable TLS material even if its counterpart is absent", async () => {
    await fs.mkdir(keyPath);
    await expect(loadOrCreateTLS()).rejects.toThrow("Could not read bridge TLS material");
    await expect(fs.stat(certPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports the fingerprint paired devices already pin", async () => {
    // The computation this file used before: SHA-256 over the certificate's
    // DER bytes, upper-case hex, colon separated. A device that paired with
    // an earlier build must see the same value.
    const { cert, fingerprint } = await loadOrCreateTLS();
    const der = Buffer.from(cert.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
    const legacy = crypto.createHash("sha256").update(der).digest("hex").toUpperCase().match(/.{2}/g)!.join(":");
    expect(fingerprint).toBe(legacy);
    expect((await loadOrCreateTLS()).fingerprint).toBe(legacy);
  });

  it.skipIf(isRoot)("keeps the identity through a spell of denied access", async () => {
    const initial = await loadOrCreateTLS();
    const keyBefore = await fs.readFile(keyPath, "utf8");
    await fs.chmod(keyPath, 0o000);
    try {
      await expect(loadOrCreateTLS()).rejects.toThrow("Could not read bridge TLS material (EACCES)");
    } finally {
      await fs.chmod(keyPath, 0o600);
    }
    expect(await fs.readFile(keyPath, "utf8")).toBe(keyBefore);
    expect((await loadOrCreateTLS()).fingerprint).toBe(initial.fingerprint);
  });

  it("rejects a certificate and a key that do not belong together", async () => {
    const first = await loadOrCreateTLS();
    await fs.rm(certPath);
    await fs.rm(keyPath);
    await loadOrCreateTLS();
    const secondKey = await fs.readFile(keyPath, "utf8");
    await fs.writeFile(certPath, first.cert);
    await expect(loadOrCreateTLS()).rejects.toThrow("Invalid bridge TLS material");
    expect(await fs.readFile(certPath, "utf8")).toBe(first.cert);
    expect(await fs.readFile(keyPath, "utf8")).toBe(secondKey);
  });

  it.skipIf(isWindows)("rejects a symbolic link where the key should be, and leaves it", async () => {
    await loadOrCreateTLS();
    const elsewhere = path.join(directory, "elsewhere.pem");
    await fs.rename(keyPath, elsewhere);
    await fs.symlink(elsewhere, keyPath);
    await expect(loadOrCreateTLS()).rejects.toThrow("Could not read bridge TLS material");
    expect((await fs.lstat(keyPath)).isSymbolicLink()).toBe(true);
  });

  it("gives two processes that start together the same identity", async () => {
    // A second copy of the module stands in for a second process: it does not
    // share the first copy's in-flight load.
    vi.resetModules();
    const other = await import("../../src/services/bridge/TLSCertificate");
    expect(other.loadOrCreateTLS).not.toBe(loadOrCreateTLS);

    const [a, b] = await Promise.all([loadOrCreateTLS(), other.loadOrCreateTLS()]);

    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.key).toBe(a.key);
    expect(await fs.readFile(certPath, "utf8")).toBe(a.cert);
    expect(await fs.readFile(keyPath, "utf8")).toBe(a.key);
    expect((await fs.readdir(directory)).sort()).toEqual(["cert.pem", "key.pem"]);
  });

  it("waits for another process that has placed the certificate and not yet the key", async () => {
    const pair = await loadOrCreateTLS();
    await fs.rm(keyPath);
    // The other process is between its two links; its key arrives shortly.
    // The path is taken now: it must not follow a later test's directory.
    const keyFile = keyPath;
    const arrives = new Promise<void>((resolve) => {
      setTimeout(() => {
        fs.writeFile(keyFile, pair.key, { mode: 0o600 }).then(resolve, () => resolve());
      }, 150);
    });

    const loaded = await loadOrCreateTLS().finally(() => arrives);

    expect(loaded.fingerprint).toBe(pair.fingerprint);
    expect(loaded.key).toBe(pair.key);
  });

  it("gives up on a lone certificate after a bounded wait and leaves it there", async () => {
    const pair = await loadOrCreateTLS();
    await fs.rm(keyPath);
    const started = Date.now();

    await expect(loadOrCreateTLS()).rejects.toThrow("Incomplete bridge TLS material");

    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(await fs.readFile(certPath, "utf8")).toBe(pair.cert);
    expect(await fs.readdir(directory)).toEqual(["cert.pem"]);
  });

  it.skipIf(isWindows)("names what is in the way when a file is not a regular file", async () => {
    const pair = await loadOrCreateTLS();
    const outside = path.join(directory, "elsewhere.pem");
    for (const plant of [
      () => fs.mkdir(keyPath),
      () => fs.symlink(path.join(directory, "nothing-there"), keyPath),
      async () => { await fs.writeFile(outside, pair.key); await fs.symlink(outside, keyPath); },
    ]) {
      await fs.rm(keyPath, { recursive: true, force: true });
      await plant();
      const failure = await loadOrCreateTLS().catch((error: Error) => error);
      expect((failure as Error).message).toBe("Could not read bridge TLS material (not a regular file)");
      expect((failure as Error).message).not.toContain(directory);
    }
    expect(await fs.readFile(certPath, "utf8")).toBe(pair.cert);
  });

  it("uses the same identity after a restart", async () => {
    const initial = await loadOrCreateTLS();
    vi.resetModules();
    const restarted = await import("../../src/services/bridge/TLSCertificate");
    expect((await restarted.loadOrCreateTLS()).fingerprint).toBe(initial.fingerprint);
  });

  it("leaves nothing behind when the key cannot be put in place", async () => {
    const realLink = fs.link.bind(fs);
    let calls = 0;
    const link = vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      return realLink(from, to);
    });
    try {
      await expect(loadOrCreateTLS()).rejects.toThrow("Could not create bridge TLS material (ENOSPC)");
    } finally {
      link.mockRestore();
    }
    expect(await fs.readdir(directory)).toEqual([]);

    // Not stuck: the next start creates a complete pair.
    const created = await loadOrCreateTLS();
    expect((await fs.readdir(directory)).sort()).toEqual(["cert.pem", "key.pem"]);
    expect((await loadOrCreateTLS()).fingerprint).toBe(created.fingerprint);
  });

  it.skipIf(isWindows)("creates the pair readable by the owner only, in a directory it tightens", async () => {
    await fs.chmod(directory, 0o755);
    await loadOrCreateTLS();
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(certPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(keyPath)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(isWindows)("tightens a directory that already holds an identity", async () => {
    const initial = await loadOrCreateTLS();
    await fs.chmod(directory, 0o755);
    expect((await loadOrCreateTLS()).fingerprint).toBe(initial.fingerprint);
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
  });
});
