import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BridgeDaemon } from "../../src/services/bridge/BridgeDaemon";
import { PaneStreamHub } from "../../src/services/bridge/PaneStreamHub";
import { PairingFlow } from "../../src/services/bridge/PairingFlow";
import { TokenStore } from "../../src/services/bridge/TokenStore";
import { WSSListener } from "../../src/services/bridge/WSSListener";
import { CLIENT_ERRORS } from "../../src/services/bridge/clientErrors";
import { PROTOCOL_VERSION } from "../../src/services/bridge/wireProtocol";
import { LogService } from "../../src/services/LogService";
import { setAtomicWriteFaultForRecoveryHarness, type AtomicWriteFault } from "../../src/utils/atomicWrite";

/**
 * The device file holds a verifier of each paired device's token, never the
 * token, and a file written by an earlier build is migrated to that form.
 *
 * The store under test is the production one, on a temporary directory made
 * for each test. The daemon tests drive it over a real TLS WebSocket. Every
 * token here is synthetic: either issued by the store under test, or a fixed
 * string written into a file that stands in for one an earlier build left.
 */

let directory: string;

vi.mock("../../src/services/bridge/paths", () => ({
  get bridgeDir() { return directory; },
  get certPath() { return path.join(directory, "cert.pem"); },
  get keyPath() { return path.join(directory, "key.pem"); },
  get tokensPath() { return path.join(directory, "devices.json"); },
}));

const devicesFile = () => path.join(directory, "devices.json");
const posix = process.platform !== "win32";
const notRoot = process.getuid?.() !== 0;

/** Computed here, apart from the store, so a change of the stored form is deliberate. */
function verifierOf(token: string): string {
  return createHash("sha256")
    .update("psyche-bridge-device-verifier\0")
    .update(Buffer.from(token, "utf16le"))
    .digest("hex");
}

const OLD_TOKENS = ["a1".repeat(32), "b2".repeat(32), "c3".repeat(32)];

function legacyRecord(token: string, index: number) {
  return {
    token,
    clientId: `ios-${index}`,
    clientName: `device ${index}`,
    pairedAt: `2026-11-0${index + 1}T00:00:00.000Z`,
    lastSeenAt: `2026-11-1${index + 1}T00:00:00.000Z`,
  };
}

function currentRecord(token: string, index: number) {
  const { token: _token, ...rest } = legacyRecord(token, index);
  return { verifier: verifierOf(token), ...rest };
}

/** A device file as a build before this change wrote it. */
async function writeLegacyFile(tokens: string[] = OLD_TOKENS): Promise<string> {
  const contents = JSON.stringify({ version: 1, devices: tokens.map(legacyRecord) }, null, 2);
  await fs.writeFile(devicesFile(), contents, { mode: 0o600 });
  return contents;
}

async function readDevices(): Promise<{ version: number; devices: Array<Record<string, unknown>> }> {
  return JSON.parse(await fs.readFile(devicesFile(), "utf8"));
}

async function inode(): Promise<number> {
  return (await fs.stat(devicesFile())).ino;
}

function fullStorage(): AtomicWriteFault {
  return { code: "ENOSPC", afterBytes: 5, matches: (target) => target === devicesFile(), landed: 0 };
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "psyche-bridge-verifier-"));
});

afterEach(async () => {
  setAtomicWriteFaultForRecoveryHarness(undefined);
  await fs.chmod(directory, 0o700).catch(() => undefined);
});

describe("what the device file holds", () => {
  afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

  it("stores a verifier of the token it issues, and the token nowhere", async () => {
    const store = new TokenStore();

    const issued = await store.issue("ios-1", "iPad");

    expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.device.verifier).toBe(verifierOf(issued.token));
    expect(issued.device).not.toHaveProperty("token");
    const text = await fs.readFile(devicesFile(), "utf8");
    expect(text).not.toContain(issued.token);
    const file = JSON.parse(text);
    expect(file.version).toBe(2);
    expect(file.devices).toHaveLength(1);
    expect(Object.keys(file.devices[0])).toEqual(["verifier", "clientId", "clientName", "pairedAt", "lastSeenAt"]);
    expect(file.devices[0].verifier).toBe(verifierOf(issued.token));
    if (posix) expect((await fs.stat(devicesFile())).mode & 0o777).toBe(0o600);
  });

  it("lists devices by verifier, with no token in what it returns", async () => {
    const store = new TokenStore();
    const issued = await store.issue("ios-1", "iPad");

    const listed = await store.list();

    expect(listed).toEqual([issued.device]);
    expect(JSON.stringify(listed)).not.toContain(issued.token);
  });

  it("accepts the token and refuses its verifier", async () => {
    const store = new TokenStore();
    const issued = await store.issue("ios-1", "iPad");

    expect((await store.validate(issued.token))?.verifier).toBe(issued.device.verifier);
    // What the file holds is not a credential: presented, it is hashed like
    // anything else and matches nothing.
    expect(await store.validate(issued.device.verifier)).toBeNull();
    expect(await store.validate(verifierOf(issued.device.verifier))).toBeNull();
  });

  it("revokes and touches a device by its verifier, and not by its token", async () => {
    const store = new TokenStore();
    const issued = await store.issue("ios-1", "iPad");
    const before = await fs.readFile(devicesFile(), "utf8");

    expect(await store.revoke(issued.token)).toBe(false);
    await store.touch(issued.token);
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
    expect(await store.validate(issued.token)).not.toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.touch(issued.device.verifier);
    expect((await store.validate(issued.token))?.lastSeenAt).not.toBe(issued.device.lastSeenAt);

    expect(await store.revoke(issued.device.verifier)).toBe(true);
    expect(await store.validate(issued.token)).toBeNull();
    expect((await readDevices()).devices).toEqual([]);
  });

  it("hashes a token over its UTF-16 code units, so two tokens never share a verifier by encoding", async () => {
    const tail = "d".repeat(40);
    await fs.writeFile(devicesFile(), JSON.stringify({
      version: 2,
      devices: [{ ...currentRecord("unused", 0), verifier: verifierOf(`\ud800${tail}`) }],
    }));
    const store = new TokenStore();

    expect(await store.validate(`\ud800${tail}`)).not.toBeNull();
    expect(await store.validate(`\ud801${tail}`)).toBeNull();
    expect(await store.validate(`�${tail}`)).toBeNull();
  });
});

describe("migrating a device file an earlier build wrote", () => {
  afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

  it("replaces every token with its verifier, in one write, and keeps no copy", async () => {
    await writeLegacyFile();
    const store = new TokenStore();

    const outcome = await store.migrate();

    expect(outcome).toEqual({ migrated: 3, failure: null });
    const text = await fs.readFile(devicesFile(), "utf8");
    for (const token of OLD_TOKENS) expect(text).not.toContain(token);
    expect(JSON.parse(text)).toEqual({ version: 2, devices: OLD_TOKENS.map(currentRecord) });
    if (posix) expect((await fs.stat(devicesFile())).mode & 0o777).toBe(0o600);
    // No backup beside it: a copy with the tokens in it would undo the change.
    expect(await fs.readdir(directory)).toEqual(["devices.json"]);
  });

  it("keeps every device working with the token it already holds", async () => {
    await writeLegacyFile();
    const store = new TokenStore();
    await store.migrate();

    for (const [index, token] of OLD_TOKENS.entries()) {
      expect(await store.validate(token)).toEqual(currentRecord(token, index));
    }
    expect(await store.validate(verifierOf(OLD_TOKENS[0]))).toBeNull();
  });

  it("does not migrate on a plain read", async () => {
    const before = await writeLegacyFile();
    const file = await inode();
    const store = new TokenStore();

    expect((await store.list()).map((device) => device.verifier)).toEqual(OLD_TOKENS.map(verifierOf));
    expect((await store.validate(OLD_TOKENS[1]))?.clientId).toBe("ios-1");
    expect(JSON.stringify(await store.list())).not.toContain(OLD_TOKENS[0]);

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
    expect(await inode()).toBe(file);
  });

  it.each([
    ["a pairing", (store: TokenStore) => store.issue("ios-9", "new")],
    ["a device being seen", (store: TokenStore) => store.touch(verifierOf(OLD_TOKENS[0]))],
    ["a revocation", (store: TokenStore) => store.revoke(verifierOf(OLD_TOKENS[2]))],
  ])("migrates inside any later write: %s", async (_label, write) => {
    await writeLegacyFile();
    const store = new TokenStore();

    await write(store);

    const text = await fs.readFile(devicesFile(), "utf8");
    for (const token of OLD_TOKENS) expect(text).not.toContain(token);
    const file = JSON.parse(text);
    expect(file.version).toBe(2);
    for (const device of file.devices) expect(device).not.toHaveProperty("token");
    expect(await store.validate(OLD_TOKENS[0])).not.toBeNull();
  });

  it.each([1, 2])("migrates a record by its own shape, in a file marked version %i", async (version) => {
    // An earlier build, run again after the migration, appends a record with a
    // token to the migrated file and leaves the version as it found it.
    await fs.writeFile(devicesFile(), JSON.stringify({
      version,
      devices: [currentRecord(OLD_TOKENS[0], 0), legacyRecord(OLD_TOKENS[1], 1)],
    }));
    const store = new TokenStore();

    expect(await store.migrate()).toEqual({ migrated: 1, failure: null });

    expect(await readDevices()).toEqual({
      version: 2,
      devices: [currentRecord(OLD_TOKENS[0], 0), currentRecord(OLD_TOKENS[1], 1)],
    });
    expect(await store.validate(OLD_TOKENS[0])).not.toBeNull();
    expect(await store.validate(OLD_TOKENS[1])).not.toBeNull();
  });

  it("migrates again a file an earlier build put back as it was, and knows only the devices that file holds", async () => {
    // A cockpit of an earlier build that was already running keeps the list
    // in memory and writes all of it back when a device connects to it.
    const store = new TokenStore();
    await writeLegacyFile();
    await store.migrate();
    const added = await store.issue("ios-9", "new");
    const putBack = await writeLegacyFile();
    expect(putBack).toContain(OLD_TOKENS[0]);

    // What that build dropped is gone: this store reads the file, not a memory of it.
    expect(await store.validate(added.token)).toBeNull();
    expect(await store.validate(OLD_TOKENS[0])).not.toBeNull();
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(putBack);

    await store.touch(verifierOf(OLD_TOKENS[0]));
    const text = await fs.readFile(devicesFile(), "utf8");
    for (const token of OLD_TOKENS) expect(text).not.toContain(token);
    expect(JSON.parse(text).version).toBe(2);
  });

  it("writes nothing when there is nothing to migrate, also after a restart", async () => {
    await writeLegacyFile();
    await new TokenStore().migrate();
    const before = await fs.readFile(devicesFile(), "utf8");
    const file = await inode();

    // A new store stands in for the next start of the cockpit.
    const restarted = new TokenStore();
    expect(await restarted.migrate()).toEqual({ migrated: 0, failure: null });

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
    expect(await inode()).toBe(file);
    expect(await restarted.validate(OLD_TOKENS[2])).not.toBeNull();
  });

  it("creates no file when there is none", async () => {
    expect(await new TokenStore().migrate()).toEqual({ migrated: 0, failure: null });
    expect(await fs.readdir(directory)).toEqual([]);
  });

  const good = legacyRecord(OLD_TOKENS[0], 0);
  it.each([
    ["a record with neither a token nor a verifier", { version: 1, devices: [good, { clientId: "c", clientName: "c", pairedAt: "", lastSeenAt: "" }] }],
    ["a record with both", { version: 2, devices: [good, { ...legacyRecord(OLD_TOKENS[1], 1), verifier: verifierOf(OLD_TOKENS[1]) }] }],
    ["a verifier that is not 64 hexadecimal digits", { version: 2, devices: [good, { ...currentRecord(OLD_TOKENS[1], 1), verifier: "abc" }] }],
    ["a verifier in capitals", { version: 2, devices: [good, { ...currentRecord(OLD_TOKENS[1], 1), verifier: verifierOf(OLD_TOKENS[1]).toUpperCase() }] }],
    ["a token that is not a string", { version: 1, devices: [good, { ...legacyRecord(OLD_TOKENS[1], 1), token: 7 }] }],
    ["a record that is not an object", { version: 1, devices: [good, "device"] }],
    ["a version it does not know", { version: 3, devices: [good] }],
    ["no version", { devices: [good] }],
    ["devices that are not a list", { version: 2, devices: { 0: good } }],
  ])("refuses a file with %s, and migrates nothing in part", async (_label, file) => {
    const contents = JSON.stringify(file);
    await fs.writeFile(devicesFile(), contents);
    const store = new TokenStore();

    await expect(store.migrate()).rejects.toThrow("Invalid bridge device store");
    await expect(store.list()).rejects.toThrow("Invalid bridge device store");
    await expect(store.validate(OLD_TOKENS[0])).rejects.toThrow("Invalid bridge device store");
    await expect(store.issue("ios-9", "new")).rejects.toThrow("Invalid bridge device store");

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(contents);
    expect(await fs.readdir(directory)).toEqual(["devices.json"]);
  });

  it("names no path and quotes no token when it refuses a file", async () => {
    await fs.writeFile(devicesFile(), JSON.stringify({ version: 3, devices: [legacyRecord(OLD_TOKENS[0], 0)] }));

    const error = await new TokenStore().migrate().then(() => null, (caught: Error) => caught);

    expect(error?.message).toContain("Invalid bridge device store");
    expect(error?.message).not.toContain(OLD_TOKENS[0]);
    expect(error?.message).not.toContain(directory);
  });
});

describe("a migration that cannot be written", () => {
  afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

  it("leaves the old file as it was, keeps every device working, and migrates at the next start", async () => {
    const before = await writeLegacyFile();
    const store = new TokenStore();
    const fault = fullStorage();
    setAtomicWriteFaultForRecoveryHarness(fault);

    const outcome = await store.migrate();

    expect(fault.landed).toBe(1);
    expect(outcome.migrated).toBe(0);
    expect(outcome.failure?.message).toBe("Could not write bridge device store (ENOSPC)");
    expect(store.migrationFailure?.message).toBe("Could not write bridge device store (ENOSPC)");
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
    expect(await fs.readdir(directory)).toEqual(["devices.json"]);
    // Served from verifiers computed in memory: no device is dropped.
    for (const token of OLD_TOKENS) expect(await store.validate(token)).not.toBeNull();
    expect((await store.list()).map((device) => device.verifier)).toEqual(OLD_TOKENS.map(verifierOf));

    setAtomicWriteFaultForRecoveryHarness(undefined);
    const restarted = new TokenStore();
    expect(await restarted.migrate()).toEqual({ migrated: 3, failure: null });
    expect(restarted.migrationFailure).toBeNull();
    expect(await readDevices()).toEqual({ version: 2, devices: OLD_TOKENS.map(currentRecord) });
  });

  it.skipIf(!posix || !notRoot)("reports a directory it may not write to the same way", async () => {
    const before = await writeLegacyFile();
    const store = new TokenStore();
    await fs.chmod(directory, 0o500);

    const outcome = await store.migrate();
    await fs.chmod(directory, 0o700);

    expect(outcome.migrated).toBe(0);
    expect(outcome.failure?.message).toBe("Could not write bridge device store (EACCES)");
    expect(outcome.failure?.message).not.toContain(directory);
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
    expect(await store.validate(OLD_TOKENS[0])).not.toBeNull();
  });

  it("stops reporting the failure when another cockpit has migrated the file meanwhile", async () => {
    await writeLegacyFile();
    const store = new TokenStore();
    setAtomicWriteFaultForRecoveryHarness(fullStorage());
    await store.migrate();
    setAtomicWriteFaultForRecoveryHarness(undefined);
    await new TokenStore().migrate();
    expect(store.migrationFailure).not.toBeNull();
    const file = await inode();

    expect(await store.migrate()).toEqual({ migrated: 0, failure: null });

    expect(store.migrationFailure).toBeNull();
    expect(await inode()).toBe(file);
  });

  it("stops reporting the failure once any write has gone through", async () => {
    await writeLegacyFile();
    const store = new TokenStore();
    setAtomicWriteFaultForRecoveryHarness(fullStorage());
    await store.migrate();
    expect(store.migrationFailure).not.toBeNull();
    setAtomicWriteFaultForRecoveryHarness(undefined);

    await store.touch(verifierOf(OLD_TOKENS[0]));

    expect(store.migrationFailure).toBeNull();
    const text = await fs.readFile(devicesFile(), "utf8");
    for (const token of OLD_TOKENS) expect(text).not.toContain(token);
  });

  it("keeps the migrated file when a later write fails", async () => {
    await writeLegacyFile();
    const store = new TokenStore();
    await store.migrate();
    const migrated = await fs.readFile(devicesFile(), "utf8");
    setAtomicWriteFaultForRecoveryHarness(fullStorage());

    await expect(store.issue("ios-9", "new")).rejects.toThrow("Could not write bridge device store (ENOSPC)");

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(migrated);
    expect(await fs.readdir(directory)).toEqual(["devices.json"]);
    expect(await store.validate(OLD_TOKENS[0])).not.toBeNull();
  });
});

describe("migrating while other things happen", () => {
  afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

  it("leaves one whole file when two cockpits migrate it at once", async () => {
    await writeLegacyFile();
    // Two stores on one file stand in for two cockpits started together.
    const stores = [new TokenStore(), new TokenStore(), new TokenStore()];

    const outcomes = await Promise.all(stores.map((store) => store.migrate()));

    for (const outcome of outcomes) expect(outcome.failure).toBeNull();
    expect(await readDevices()).toEqual({ version: 2, devices: OLD_TOKENS.map(currentRecord) });
    expect(await fs.readdir(directory)).toEqual(["devices.json"]);
    for (const store of stores) {
      for (const token of OLD_TOKENS) expect(await store.validate(token)).not.toBeNull();
    }
  });

  it("keeps a pairing that lands while the same cockpit is migrating, whichever is asked for first", async () => {
    // Several rounds: an unqueued migration would lose the pairing only when
    // its write happens to land second.
    for (let round = 0; round < 12; round += 1) {
      await writeLegacyFile();
      const store = new TokenStore();

      const pairingFirst = round % 2 === 1;
      const pairing = pairingFirst ? store.issue("ios-9", "new") : null;
      const migration = store.migrate();
      const [outcome, issued] = await Promise.all([migration, pairing ?? store.issue("ios-9", "new")]);

      expect(outcome.failure).toBeNull();
      expect(outcome.migrated).toBe(pairingFirst ? 0 : 3);
      const file = await readDevices();
      expect(file.devices.map((device) => device.verifier)).toEqual([...OLD_TOKENS.map(verifierOf), issued.device.verifier]);
      expect(JSON.stringify(file)).not.toContain(OLD_TOKENS[0]);
      expect(await store.validate(issued.token)).not.toBeNull();
      expect(await store.validate(OLD_TOKENS[0])).not.toBeNull();
    }
  });

  it("answers a device correctly whether it asks before, during or after the migration", async () => {
    await writeLegacyFile();
    const store = new TokenStore();

    const before = await store.validate(OLD_TOKENS[1]);
    const [, during, refused] = await Promise.all([
      store.migrate(),
      store.validate(OLD_TOKENS[1]),
      store.validate("f".repeat(64)),
    ]);
    const after = await store.validate(OLD_TOKENS[1]);

    expect(before).toEqual(currentRecord(OLD_TOKENS[1], 1));
    expect(during).toEqual(currentRecord(OLD_TOKENS[1], 1));
    expect(after).toEqual(currentRecord(OLD_TOKENS[1], 1));
    expect(refused).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Through the daemon, over a real TLS WebSocket
// ---------------------------------------------------------------------------

class QuietHub extends PaneStreamHub {
  override start(): void {}
  override stop(): void {}
  override async sendInput(): Promise<void> {}
}

let running: BridgeDaemon[] = [];
let clients: WebSocket[] = [];

function newDaemon() {
  const pairing = new PairingFlow();
  const daemon = new BridgeDaemon({
    serverId: "test-srv",
    serverName: "test-host",
    projectName: "psyche",
    sessionName: "test-session",
    hubFactory: () => new QuietHub("test-session"),
    paneProvider: () => [],
    projectProvider: () => [],
    ritualProvider: () => [],
    launchRitual: async () => {},
    pairingFlow: pairing,
    // Nothing is advertised on the network the tests run on.
    bonjourFactory: () => ({ publish() {}, async stop() {} }),
    // No tokenStore override: this is the production device store.
  });
  running.push(daemon);
  return { daemon, pairing };
}

async function connect(port: number) {
  const socket = new WebSocket(`wss://127.0.0.1:${port}`, { rejectUnauthorized: false });
  clients.push(socket);
  const messages: any[] = [];
  socket.on("message", (data) => { messages.push(JSON.parse(data.toString("utf8"))); });
  socket.on("error", () => {});
  let closed = false;
  socket.on("close", () => { closed = true; });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  let pings = 0;
  const client = {
    messages,
    send: (msg: unknown) => socket.send(JSON.stringify(msg)),
    async until(predicate: () => boolean, label: string, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}; saw ${JSON.stringify(messages)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    /** Frames are handled in order, so this pong follows every earlier answer. */
    async settle() {
      pings += 1;
      const token = `settle-${pings}`;
      client.send({ type: "ping", payload: { token } });
      await client.until(() => messages.some((m) => m.type === "pong" && m.payload.token === token), token);
    },
    errors: () => messages.filter((m) => m.type === "error").map((m) => m.payload),
    isClosed: () => closed,
  };
  return client;
}

function hello(token: string | null) {
  return { type: "hello", payload: { clientId: "c", clientName: "c", protocolVersion: PROTOCOL_VERSION, token } };
}

/** Pair one device through the real flow and return the token it was sent. */
async function pairDevice(port: number, pairing: PairingFlow): Promise<string> {
  const client = await connect(port);
  const window = pairing.open();
  client.send({ type: "pair", payload: { code: window.code, clientId: "c", clientName: "c" } });
  await client.until(() => client.messages.some((m) => m.type === "pairAccepted"), "pairAccepted");
  return client.messages.find((m) => m.type === "pairAccepted").payload.token;
}

/** True when the device is let in: an authenticated request is answered and nothing is refused. */
async function authenticates(port: number, token: string): Promise<boolean> {
  const client = await connect(port);
  client.send(hello(token));
  client.send({ type: "listPanes", payload: {} });
  await client.settle();
  return client.errors().length === 0 && client.messages.some((m) => m.type === "paneList");
}

/**
 * Every string a session holds, however deep, apart from its transport: the
 * socket's own buffers are the library's, and are bytes, not strings.
 */
function stringsHeldBy(session: object): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number) => {
    if (typeof value === "string") { found.push(value); return; }
    if (typeof value !== "object" || value === null || seen.has(value) || depth > 6) return;
    seen.add(value);
    const entries = value instanceof Map ? [...value.entries()].flat()
      : value instanceof Set ? [...value.values()]
      : Object.values(value);
    for (const entry of entries) walk(entry, depth + 1);
  };
  for (const [name, value] of Object.entries(session)) {
    if (name !== "ctx") walk(value, 0);
  }
  return found;
}

describe("the bridge and its device file", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const c of clients) {
      try { c.close(); } catch { /* already gone */ }
    }
    clients = [];
    await Promise.all(running.map((d) => d.stop().catch(() => {})));
    running = [];
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("sends a device its token at pairing and keeps only the verifier", async () => {
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();

    const token = await pairDevice(port, pairing);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const text = await fs.readFile(devicesFile(), "utf8");
    expect(text).not.toContain(token);
    expect(JSON.parse(text).devices.map((device: any) => device.verifier)).toEqual([verifierOf(token)]);
    expect(JSON.stringify(await daemon.listDevices())).not.toContain(token);
    expect(await authenticates(port, token)).toBe(true);
  });

  it("refuses the stored verifier when it is presented as a token", async () => {
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const token = await pairDevice(port, pairing);
    const [stored] = (await readDevices()).devices;
    expect(stored.verifier).toBe(verifierOf(token));

    const client = await connect(port);
    client.send(hello(String(stored.verifier)));
    client.send({ type: "listPanes", payload: {} });
    await client.settle();

    expect(client.errors().map((error) => error.code)).toEqual(["invalid_token", "not_authenticated"]);
    expect(client.messages.some((m) => m.type === "paneList")).toBe(false);
  });

  it("migrates at start, before it listens, and lets in a device paired by an earlier build", async () => {
    await writeLegacyFile();
    const info = vi.spyOn(LogService.getInstance(), "info").mockImplementation(() => {});
    const { daemon } = newDaemon();
    // What the file holds at the moment the listener is asked to listen.
    const atListen: string[] = [];
    const listen = WSSListener.prototype.start;
    vi.spyOn(WSSListener.prototype, "start").mockImplementation(function (this: WSSListener) {
      atListen.push(readFileSync(devicesFile(), "utf8"));
      return listen.call(this);
    });

    const { port } = await daemon.start();

    expect(atListen).toHaveLength(1);
    for (const token of OLD_TOKENS) expect(atListen[0]).not.toContain(token);
    expect(JSON.parse(atListen[0]).version).toBe(2);
    // No device has connected yet.
    const text = await fs.readFile(devicesFile(), "utf8");
    for (const token of OLD_TOKENS) expect(text).not.toContain(token);
    expect(JSON.parse(text)).toEqual({ version: 2, devices: OLD_TOKENS.map(currentRecord) });
    expect(daemon.deviceStoreNotice()).toBeNull();
    const lines = info.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("3 device(s)"))).toBe(true);
    for (const line of lines) for (const token of OLD_TOKENS) expect(line).not.toContain(token);

    expect(await authenticates(port, OLD_TOKENS[0])).toBe(true);
    expect(await authenticates(port, OLD_TOKENS[2])).toBe(true);
    expect(await authenticates(port, verifierOf(OLD_TOKENS[0]))).toBe(false);
  });

  it("ends a hello still being checked when an earlier build's device is revoked, and holds no token meanwhile", async () => {
    // #719's order, over the production store and a migrated file: the lookup
    // has read the list, the revoke returns, then the lookup finishes.
    await writeLegacyFile();
    const { daemon } = newDaemon();
    const { port } = await daemon.start();
    let markRead!: () => void;
    const lookupRead = new Promise<void>((resolve) => { markRead = resolve; });
    let release!: () => void;
    const lookupMayFinish = new Promise<void>((resolve) => { release = resolve; });
    const validate = TokenStore.prototype.validate;
    vi.spyOn(TokenStore.prototype, "validate").mockImplementation(async function (this: TokenStore, token: string) {
      const record = await validate.call(this, token);
      markRead();
      await lookupMayFinish;
      return record;
    });

    try {
      const client = await connect(port);
      client.send(hello(OLD_TOKENS[0]));
      await lookupRead;

      const sessions = [...(daemon as any).listener.activeSessions];
      expect(sessions).toHaveLength(1);
      expect(sessions[0].authenticatingVerifier).toBe(verifierOf(OLD_TOKENS[0]));
      expect(stringsHeldBy(sessions[0])).not.toContain(OLD_TOKENS[0]);

      const listed = (await daemon.listDevices()).find((device: any) => device.clientId === "ios-0");
      expect(await daemon.revokeDevice(listed!.verifier)).toBe(true);
      release();
      client.send({ type: "listPanes", payload: {} });
      await client.until(() => client.isClosed(), "the revoked session to close");

      expect(client.errors()).toContainEqual({ code: "closing", message: "revoked by host" });
      expect(client.messages.some((m) => m.type === "paneList")).toBe(false);
    } finally {
      release();
    }
    expect(await authenticates(port, OLD_TOKENS[0])).toBe(false);
    expect(await authenticates(port, OLD_TOKENS[1])).toBe(true);
  });

  it("clears the in-flight mark when a hello's token is not recognized", async () => {
    const { daemon } = newDaemon();
    const { port } = await daemon.start();
    const client = await connect(port);

    client.send(hello("not-a-paired-token"));
    await client.settle();

    expect(client.errors().map((error) => error.code)).toEqual(["invalid_token"]);
    const sessions = [...(daemon as any).listener.activeSessions];
    expect(sessions).toHaveLength(1);
    expect(sessions[0].authenticatingVerifier).toBeNull();
    expect(sessions[0].verifier).toBeNull();
  });

  it("records when a device was last seen under its verifier, and migrates a record an earlier build added since", async () => {
    await writeLegacyFile([OLD_TOKENS[0]]);
    const { daemon } = newDaemon();
    const { port } = await daemon.start();
    // An earlier build, run meanwhile, pairs a device and appends its token.
    const file = await readDevices();
    file.devices.push(legacyRecord(OLD_TOKENS[1], 1));
    await fs.writeFile(devicesFile(), JSON.stringify(file));

    expect(await authenticates(port, OLD_TOKENS[0])).toBe(true);

    const after = await readDevices();
    expect(after.devices.map((device) => device.verifier)).toEqual([verifierOf(OLD_TOKENS[0]), verifierOf(OLD_TOKENS[1])]);
    expect(after.devices[0].lastSeenAt).not.toBe(currentRecord(OLD_TOKENS[0], 0).lastSeenAt);
    expect(after.devices[1].lastSeenAt).toBe(currentRecord(OLD_TOKENS[1], 1).lastSeenAt);
    expect(await fs.readFile(devicesFile(), "utf8")).not.toContain(OLD_TOKENS[1]);
    expect(await authenticates(port, OLD_TOKENS[1])).toBe(true);
  });

  it("keeps the migrated file and its devices across a restart", async () => {
    await writeLegacyFile();
    const first = newDaemon();
    await first.daemon.start();
    await first.daemon.stop();
    const migrated = await fs.readFile(devicesFile(), "utf8");
    const file = await inode();

    const second = newDaemon();
    const { port } = await second.daemon.start();

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(migrated);
    expect(await inode()).toBe(file);
    expect(await authenticates(port, OLD_TOKENS[1])).toBe(true);
  });

  it("starts when the migration cannot be written, says so, and migrates at the next start", async () => {
    const before = await writeLegacyFile();
    const warn = vi.spyOn(LogService.getInstance(), "warn").mockImplementation(() => {});
    vi.spyOn(LogService.getInstance(), "error").mockImplementation(() => {});
    const fault = fullStorage();
    setAtomicWriteFaultForRecoveryHarness(fault);
    const first = newDaemon();

    const { port } = await first.daemon.start();

    expect(fault.landed).toBe(1);
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
    expect(first.daemon.deviceStoreNotice()).toContain("Could not write bridge device store (ENOSPC)");
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.filter((line) => line.includes("Could not write bridge device store (ENOSPC)"))).toHaveLength(1);
    for (const line of warnings) {
      expect(line).not.toContain(directory);
      for (const token of OLD_TOKENS) expect(line).not.toContain(token);
    }
    // No device is dropped for it. With the storage still full, the write of
    // when the device was last seen fails too. The device is let in and is
    // sent no error for that: the iOS client ends the connection on one.
    const failures = vi.spyOn(LogService.getInstance(), "error");
    const device = await connect(port);
    device.send(hello(OLD_TOKENS[0]));
    device.send({ type: "listPanes", payload: {} });
    await device.settle();
    expect(device.messages.some((m) => m.type === "paneList")).toBe(true);
    expect(device.errors()).toEqual([]);
    expect(failures.mock.calls.map((call) => String(call[0]))).toEqual([
      "bridge record of when a device was last seen failed (Could not write bridge device store (ENOSPC))",
    ]);
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);

    // No pairing window while the list takes no write: the code would be
    // spent and the device not stored.
    const opened = vi.fn();
    first.pairing.on("open", opened);
    await expect(first.daemon.openPairWindow()).rejects.toThrow("Could not write bridge device store (ENOSPC)");
    expect(opened).not.toHaveBeenCalled();
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);

    await first.daemon.stop();
    setAtomicWriteFaultForRecoveryHarness(undefined);
    const second = newDaemon();
    const restarted = await second.daemon.start();

    expect(await readDevices()).toEqual({ version: 2, devices: OLD_TOKENS.map(currentRecord) });
    expect(second.daemon.deviceStoreNotice()).toBeNull();
    expect(await authenticates(restarted.port, OLD_TOKENS[0])).toBe(true);
  });

  it("opens a pairing window again once the migration can be written, and has migrated by then", async () => {
    await writeLegacyFile();
    vi.spyOn(LogService.getInstance(), "warn").mockImplementation(() => {});
    setAtomicWriteFaultForRecoveryHarness(fullStorage());
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    expect(daemon.deviceStoreNotice()).not.toBeNull();
    setAtomicWriteFaultForRecoveryHarness(undefined);

    const window = await daemon.openPairWindow();

    expect(window.code).toMatch(/^\d{6}$/);
    expect(daemon.deviceStoreNotice()).toBeNull();
    expect(await readDevices()).toEqual({ version: 2, devices: OLD_TOKENS.map(currentRecord) });
    pairing.close("manual");
    expect(await authenticates(port, OLD_TOKENS[0])).toBe(true);
  });

  it("still reports a failed write to a device when no migration is pending, as before", async () => {
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const token = await pairDevice(port, pairing);
    vi.spyOn(LogService.getInstance(), "error").mockImplementation(() => {});
    setAtomicWriteFaultForRecoveryHarness(fullStorage());

    const device = await connect(port);
    device.send(hello(token));
    await device.settle();

    expect(device.errors()).toEqual([CLIENT_ERRORS.requestFailed]);
  });

  it("does not migrate for a bridge that then cannot start", async () => {
    const before = await writeLegacyFile();
    // A certificate with no key: the bridge reports its identity as incomplete.
    const identity = newDaemon();
    await fs.rename(devicesFile(), path.join(directory, "devices.aside"));
    await identity.daemon.start();
    await identity.daemon.stop();
    await fs.rename(path.join(directory, "devices.aside"), devicesFile());
    await fs.rm(path.join(directory, "key.pem"));

    await expect(newDaemon().daemon.start()).rejects.toThrow("Incomplete bridge TLS material");

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(before);
  });

  it("writes no token to the host log while it pairs, lets in, refuses and revokes a device", async () => {
    const log = LogService.getInstance();
    const spies = (["debug", "info", "warn", "error"] as const).map((level) => vi.spyOn(log, level).mockImplementation(() => {}));
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();

    const token = await pairDevice(port, pairing);
    expect(await authenticates(port, token)).toBe(true);
    expect(await authenticates(port, "f".repeat(64))).toBe(false);
    expect(await daemon.revokeDevice(verifierOf(token))).toBe(true);
    expect(await authenticates(port, token)).toBe(false);

    const written = spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")));
    for (const line of written) {
      expect(line).not.toContain(token);
      expect(line).not.toContain(verifierOf(token));
      expect(line).not.toContain("f".repeat(64));
    }
  });

  it("revokes a device by the verifier the device list gives, closes its session, and refuses its token", async () => {
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const kept = await pairDevice(port, pairing);
    const revoked = await pairDevice(port, pairing);
    const session = await connect(port);
    session.send(hello(revoked));
    await session.settle();
    expect(session.errors()).toEqual([]);

    // The token is not what a device is revoked by, and does nothing here.
    expect(await daemon.revokeDevice(revoked)).toBe(false);
    expect(session.isClosed()).toBe(false);

    const listed = await daemon.listDevices();
    const device = listed.find((entry) => entry.verifier === verifierOf(revoked));
    expect(device).toBeDefined();
    expect(await daemon.revokeDevice(device!.verifier)).toBe(true);

    await session.until(() => session.isClosed(), "the revoked device's session to close");
    expect(session.errors()).toEqual([{ code: "closing", message: "revoked by host" }]);
    expect(await authenticates(port, revoked)).toBe(false);
    expect(await authenticates(port, kept)).toBe(true);
    expect((await readDevices()).devices.map((entry) => entry.verifier)).toEqual([verifierOf(kept)]);
  });

  it("keeps no token on a session once the frame that carried it is handled", async () => {
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const token = await pairDevice(port, pairing);
    const client = await connect(port);
    client.send(hello(token));
    await client.settle();
    expect(client.errors()).toEqual([]);

    const sessions = [...(daemon as unknown as { listener: { activeSessions: Iterable<object> } }).listener.activeSessions];

    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      const held = stringsHeldBy(session);
      expect(held.filter((value) => value.includes(token))).toEqual([]);
      expect(held).toContain(verifierOf(token));
    }
  });
});
