import fs from "node:fs/promises";
import crypto from "node:crypto";
import selfsigned from "selfsigned";
import { bridgeDir, certPath, keyPath } from "./paths.js";
import { BridgeStateError, ensurePrivateDirectory, errnoName, readStateFile } from "./readStateFile.js";

export interface TLSMaterial {
  cert: string;        // PEM
  key: string;         // PEM
  fingerprint: string; // colon-separated uppercase hex of SHA-256
}

/**
 * The certificate is the host's identity: every paired device pins its
 * fingerprint. So it is created once, when neither file exists, and never
 * replaced. Anything else that is wrong with it stops the bridge and is left
 * for the user to decide, because a silently regenerated certificate looks to
 * every device like a different host.
 */
export const TLS_INCOMPLETE_MESSAGE =
  "Incomplete bridge TLS material: cert.pem or key.pem is missing and nothing was regenerated. "
  + "Restore the missing file, or delete both to create a new identity (paired devices must pair again).";
export const TLS_INVALID_MESSAGE =
  "Invalid bridge TLS material: cert.pem and key.pem are not a matching certificate and key, and nothing was regenerated. "
  + "Restore them, or delete both to create a new identity (paired devices must pair again).";

/**
 * How long to wait for another process that is creating the pair right now.
 * Two cockpits started together on a machine with no identity yet both find
 * nothing; one creates it and the other must end up using the same one.
 */
const CREATION_WAIT_ATTEMPTS = 5;
const CREATION_WAIT_MS = 100;

let pendingLoad: Promise<TLSMaterial> | undefined;

/** Returns existing TLS material, creating fresh self-signed material only when both files are absent. */
export function loadOrCreateTLS(): Promise<TLSMaterial> {
  pendingLoad ??= loadPair().finally(() => { pendingLoad = undefined; });
  return pendingLoad;
}

async function loadPair(): Promise<TLSMaterial> {
  await ensurePrivateDirectory(bridgeDir, "bridge directory");
  for (let attempt = 0; ; attempt += 1) {
    const [cert, key] = await Promise.all([
      readStateFile(certPath, "bridge TLS material"),
      readStateFile(keyPath, "bridge TLS material"),
    ]);
    if (cert !== null && key !== null) return validatedPair(cert, key);
    if (cert === null && key === null) {
      const created = await generateAndStore();
      if (created) return created;
      // Another process put a certificate there first; read its pair.
    }
    // One file without the other. Either another process is between its two
    // writes, which passes, or the pair really is incomplete, which does not.
    if (attempt >= CREATION_WAIT_ATTEMPTS) throw new BridgeStateError(TLS_INCOMPLETE_MESSAGE);
    await new Promise((resolve) => setTimeout(resolve, CREATION_WAIT_MS));
  }
}

function validatedPair(cert: string, key: string): TLSMaterial {
  try {
    const certificate = new crypto.X509Certificate(cert);
    if (!certificate.checkPrivateKey(crypto.createPrivateKey(key))) throw new Error("Mismatched key");
    return { cert, key, fingerprint: certificate.fingerprint256 };
  } catch {
    // The parser's own message can quote key material.
    throw new BridgeStateError(TLS_INVALID_MESSAGE);
  }
}

/**
 * Create the pair. Returns `null` when a certificate already exists, which
 * means another process got there first.
 *
 * Each file is written and synced under a temporary name and then hard-linked
 * into place. A link fails if the name is taken, so an existing file is never
 * replaced, and a reader never sees a half-written one.
 */
async function generateAndStore(): Promise<TLSMaterial | null> {
  const attrs = [{ name: "commonName", value: "psyche" }];
  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate.getTime() + 3650 * 24 * 60 * 60 * 1000);
  const pems = await selfsigned.generate(attrs, {
    keySize: 2048,
    notBeforeDate,
    notAfterDate,
    algorithm: "sha256",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "localhost" },
          { type: 7, ip: "127.0.0.1" },
        ],
      },
    ],
  });

  const suffix = `.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const certTemp = certPath + suffix;
  const keyTemp = keyPath + suffix;
  let certLinked = false;
  try {
    await writePrivateFile(certTemp, pems.cert);
    await writePrivateFile(keyTemp, pems.private);
    try {
      await fs.link(certTemp, certPath);
    } catch (error) {
      if (errnoName(error) === "EEXIST") return null;
      throw error;
    }
    certLinked = true;
    await fs.link(keyTemp, keyPath);
    certLinked = false;
  } catch (error) {
    // The certificate this call just placed has no key beside it. Leaving it
    // would turn one failed start into a bridge that never starts again.
    if (certLinked) await fs.unlink(certPath).catch(() => {});
    throw new BridgeStateError("Could not create bridge TLS material", error);
  } finally {
    await fs.unlink(certTemp).catch(() => {});
    await fs.unlink(keyTemp).catch(() => {});
  }
  return {
    cert: pems.cert,
    key: pems.private,
    fingerprint: new crypto.X509Certificate(pems.cert).fingerprint256,
  };
}

async function writePrivateFile(filePath: string, contents: string): Promise<void> {
  const handle = await fs.open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
