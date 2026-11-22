import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateTLS } from "../../src/services/bridge/TLSCertificate";
import { certPath, keyPath } from "../../src/services/bridge/paths";

let directory: string;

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
});
