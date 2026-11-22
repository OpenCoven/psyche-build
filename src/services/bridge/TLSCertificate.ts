import fs from "node:fs/promises";
import crypto from "node:crypto";
import selfsigned from "selfsigned";
import { bridgeDir, certPath, keyPath } from "./paths.js";
import { readStateFile } from "./readStateFile.js";

export interface TLSMaterial {
  cert: string;        // PEM
  key: string;         // PEM
  fingerprint: string; // colon-separated uppercase hex of SHA-256
}

let pendingLoad: Promise<TLSMaterial> | undefined;

/** Returns existing TLS material, creating fresh self-signed material only when both files are absent. */
export function loadOrCreateTLS(): Promise<TLSMaterial> {
  pendingLoad ??= loadPair().finally(() => { pendingLoad = undefined; });
  return pendingLoad;
}

async function loadPair(): Promise<TLSMaterial> {
  const [cert, key] = await Promise.all([
    readStateFile(certPath, "bridge TLS material"),
    readStateFile(keyPath, "bridge TLS material"),
  ]);
  if (cert === null && key === null) return generateAndStore();
  if (cert === null || key === null) throw new Error("Incomplete bridge TLS material");
  try {
    const certificate = new crypto.X509Certificate(cert);
    if (!certificate.checkPrivateKey(crypto.createPrivateKey(key))) throw new Error("Mismatched key");
    return { cert, key, fingerprint: certificate.fingerprint256 };
  } catch {
    throw new Error("Invalid bridge TLS material");
  }
}

async function generateAndStore(): Promise<TLSMaterial> {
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
  try {
    await fs.mkdir(bridgeDir, { recursive: true, mode: 0o700 });
    // Exclusive creation also prevents a concurrent process from replacing a pair.
    await fs.writeFile(certPath, pems.cert, { mode: 0o600, flag: "wx" });
    await fs.writeFile(keyPath, pems.private, { mode: 0o600, flag: "wx" });
  } catch {
    throw new Error("Could not create bridge TLS material");
  }
  return {
    cert: pems.cert,
    key: pems.private,
    fingerprint: new crypto.X509Certificate(pems.cert).fingerprint256,
  };
}
