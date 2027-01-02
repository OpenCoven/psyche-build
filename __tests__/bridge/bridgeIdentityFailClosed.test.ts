import { runPairAction } from "../../src/actions/implementations/pairAction";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BridgeDaemon } from "../../src/services/bridge/BridgeDaemon";
import { PaneStreamHub } from "../../src/services/bridge/PaneStreamHub";
import { PairingFlow } from "../../src/services/bridge/PairingFlow";
import { TokenStore, deviceVerifier } from "../../src/services/bridge/TokenStore";
import { PROTOCOL_VERSION } from "../../src/services/bridge/wireProtocol";
import { LogService } from "../../src/services/LogService";

/**
 * The bridge's identity on disk, driven through the daemon over a real TLS
 * WebSocket with the real device store and certificate loader.
 *
 * The rule under test: a file that is missing is the only empty state. A
 * device list or certificate that is there but wrong stops the bridge, or the
 * request, and is left exactly as it was found. Nothing is regenerated.
 *
 * Every file lives in a temporary directory made for the test. Tokens are
 * issued by the store under test and exist nowhere else.
 */

let directory: string;

vi.mock("../../src/services/bridge/paths", () => ({
  get bridgeDir() { return directory; },
  get certPath() { return path.join(directory, "cert.pem"); },
  get keyPath() { return path.join(directory, "key.pem"); },
  get tokensPath() { return path.join(directory, "devices.json"); },
}));

const devicesFile = () => path.join(directory, "devices.json");
const CORRUPT = '{"version":1,"devices":[{"token":"synthetic-half-written';

class QuietHub extends PaneStreamHub {
  override start(): void {}
  override stop(): void {}
  override async sendInput(): Promise<void> {}
}

let running: BridgeDaemon[] = [];
let clients: WebSocket[] = [];

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "psyche-bridge-id-"));
});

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
  const raw: string[] = [];
  socket.on("message", (data) => {
    const text = data.toString("utf8");
    raw.push(text);
    messages.push(JSON.parse(text));
  });
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  let pings = 0;
  const client = {
    messages,
    raw,
    send: (msg: unknown) => socket.send(JSON.stringify(msg)),
    async until(predicate: () => boolean, label: string, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label}; saw ${JSON.stringify(messages)}`);
        }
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
  };
  return client;
}

function hello(token: string | null) {
  return { type: "hello", payload: { clientId: "c", clientName: "c", protocolVersion: PROTOCOL_VERSION, token } };
}

/** Pair one device through the real flow and return its token. */
async function pairDevice(port: number, pairing: PairingFlow): Promise<string> {
  const client = await connect(port);
  const window = pairing.open();
  client.send({ type: "pair", payload: { code: window.code, clientId: "c", clientName: "c" } });
  await client.until(() => client.messages.some((m) => m.type === "pairAccepted"), "pairAccepted");
  return client.messages.find((m) => m.type === "pairAccepted").payload.token;
}

function spyOnErrorLog() {
  return vi.spyOn(LogService.getInstance(), "error").mockImplementation(() => {});
}

describe("bridge identity on disk: starting", () => {
  it("does not start on a device list it cannot read as one, and creates nothing", async () => {
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");
    const { daemon } = newDaemon();

    await expect(daemon.start()).rejects.toThrow("Invalid bridge device store");

    expect(await fs.readFile(devicesFile(), "utf8")).toBe(CORRUPT);
    expect(await fs.readdir(directory)).toEqual(["devices.json"]);
  });

  it("does not start with a certificate and no key, and leaves the certificate", async () => {
    const first = newDaemon();
    await first.daemon.start();
    await first.daemon.stop();
    const cert = await fs.readFile(path.join(directory, "cert.pem"), "utf8");
    await fs.rm(path.join(directory, "key.pem"));

    await expect(newDaemon().daemon.start()).rejects.toThrow("Incomplete bridge TLS material");

    expect(await fs.readFile(path.join(directory, "cert.pem"), "utf8")).toBe(cert);
    expect(await fs.readdir(directory)).toEqual(["cert.pem"]);
  });

  it("keeps its fingerprint and its paired device across a restart", async () => {
    const first = newDaemon();
    const started = await first.daemon.start();
    const token = await pairDevice(started.port, first.pairing);
    await first.daemon.stop();

    const second = newDaemon();
    const restarted = await second.daemon.start();
    const client = await connect(restarted.port);
    client.send(hello(token));
    client.send({ type: "listPanes", payload: {} });
    await client.settle();

    expect(restarted.fingerprint).toBe(started.fingerprint);
    expect(client.errors()).toEqual([]);
    expect(client.messages.some((m) => m.type === "paneList")).toBe(true);
  });
});

describe("bridge identity on disk: the device list goes bad while the bridge runs", () => {
  it("refuses a paired device without erasing it, and says so in the host log", async () => {
    const log = spyOnErrorLog();
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const token = await pairDevice(port, pairing);
    const good = await fs.readFile(devicesFile(), "utf8");
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");

    const client = await connect(port);
    client.send(hello(token));
    client.send({ type: "listPanes", payload: {} });
    await client.settle();

    // The peer learns nothing about why, and is not authenticated.
    expect(client.errors()).toEqual([
      { code: "parse_failed", message: "frame rejected" },
      { code: "not_authenticated", message: "pair first" },
    ]);
    for (const frame of client.raw) {
      expect(frame).not.toContain(directory);
      expect(frame).not.toContain("device store");
    }
    // The file is as it was found: corrupt, and not replaced by an empty list.
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(CORRUPT);
    // The host is told which file and what to do, with no path.
    const entries = log.mock.calls.map((call) => String(call[0]));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("bridge request before authentication failed (Invalid bridge device store");
    expect(entries[0]).toContain("move it aside");
    expect(entries[0]).not.toContain(directory);

    // Once the user restores the file, the same running bridge accepts the device.
    await fs.writeFile(devicesFile(), good, "utf8");
    const again = await connect(port);
    again.send(hello(token));
    again.send({ type: "listPanes", payload: {} });
    await again.settle();
    expect(again.errors()).toEqual([]);
  });

  it("does not let a new pairing overwrite the list", async () => {
    spyOnErrorLog();
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    await pairDevice(port, pairing);
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");

    const client = await connect(port);
    const window = pairing.open();
    client.send({ type: "pair", payload: { code: window.code, clientId: "new", clientName: "new" } });
    await client.settle();

    expect(client.messages.some((m) => m.type === "pairAccepted")).toBe(false);
    expect(client.errors()).toEqual([{ code: "parse_failed", message: "frame rejected" }]);
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(CORRUPT);
    expect((await fs.readdir(directory)).sort()).toEqual(["cert.pem", "devices.json", "key.pem"]);
  });

  it("shows only tailnet candidates with the live port and pin in the local pairing banner", async () => {
    const { daemon } = newDaemon();
    const { port, fingerprint } = await daemon.start();
    const address = (ip: string) => ({
      address: ip, family: "IPv4" as const, internal: false, netmask: "", mac: "", cidr: null,
    });
    const interfaces = vi.spyOn(os, "networkInterfaces").mockReturnValue({
      en0: [address("192.168.1.1"), address("100.63.255.255"), address("100.128.0.1")],
      utun: [address("100.64.0.1"), address("100.127.255.254")],
    });
    const showPairBanner = vi.fn();
    await runPairAction({ bridgeDaemon: daemon, showPairBanner });
    const pin = fingerprint.replaceAll(":", "").toLowerCase();
    expect(showPairBanner.mock.calls[0][0].addresses).toEqual([
      `wss://100.64.0.1:${port}#${pin}`,
      `wss://100.127.255.254:${port}#${pin}`,
    ]);
    interfaces.mockReturnValue({});
    await runPairAction({ bridgeDaemon: daemon, showPairBanner });
    expect(showPairBanner.mock.calls[1][0].addresses).toEqual([]);
  });

  it("opens no pairing window on a list it cannot read, and opens one again when it can", async () => {
    const { daemon, pairing } = newDaemon();
    await daemon.start();
    const opened = vi.fn();
    pairing.on("open", opened);
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");

    await expect(daemon.openPairWindow()).rejects.toThrow("Invalid bridge device store");
    expect(opened).not.toHaveBeenCalled();
    expect(pairing.attempt("000000")).toBe("no_window_open");
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(CORRUPT);

    await fs.rm(devicesFile());
    const window = await daemon.openPairWindow();
    expect(window.code).toMatch(/^\d{6}$/);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("opens no pairing window on a bridge that did not start or has stopped", async () => {
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");
    const failed = newDaemon();
    const opened = vi.fn();
    failed.pairing.on("open", opened);
    await expect(failed.daemon.start()).rejects.toThrow("Invalid bridge device store");
    await expect(failed.daemon.openPairWindow()).rejects.toThrow("The bridge is not running");

    await fs.rm(devicesFile());
    const stopped = newDaemon();
    stopped.pairing.on("open", opened);
    await stopped.daemon.start();
    await stopped.daemon.stop();
    await expect(stopped.daemon.openPairWindow()).rejects.toThrow("The bridge is not running");
    expect(opened).not.toHaveBeenCalled();
  });

  it("does not revoke on the strength of a list it cannot read", async () => {
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const token = await pairDevice(port, pairing);
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");

    await expect(daemon.revokeDevice(deviceVerifier(token))).rejects.toThrow("Invalid bridge device store");
    await expect(daemon.listDevices()).rejects.toThrow("Invalid bridge device store");
    expect(await fs.readFile(devicesFile(), "utf8")).toBe(CORRUPT);
  });

  it("writes the host log on the 1st, 2nd and 4th refused hello, not on every one", async () => {
    const log = spyOnErrorLog();
    const { daemon, pairing } = newDaemon();
    const { port } = await daemon.start();
    const token = await pairDevice(port, pairing);
    await fs.writeFile(devicesFile(), CORRUPT, "utf8");

    // One hello per connection is allowed, and four connections per address.
    for (let i = 0; i < 5; i += 1) {
      const client = await connect(port);
      client.send(hello(token));
      await client.settle();
      clients.pop()!.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(log.mock.calls).toHaveLength(3);
    expect(String(log.mock.calls[2][0])).toContain("4 such failures since start");
  });

  it("keeps the list when a second bridge on the same files revokes a device", async () => {
    const first = newDaemon();
    const { port } = await first.daemon.start();
    const kept = await pairDevice(port, first.pairing);
    const revoked = await pairDevice(port, first.pairing);

    // A second store on the same file stands in for a second cockpit.
    expect(await new TokenStore().revoke(deviceVerifier(revoked))).toBe(true);

    const refused = await connect(port);
    refused.send(hello(revoked));
    await refused.settle();
    const accepted = await connect(port);
    accepted.send(hello(kept));
    accepted.send({ type: "listPanes", payload: {} });
    await accepted.settle();

    expect(refused.errors()).toEqual([{ code: "invalid_token", message: "token not recognized" }]);
    expect(accepted.errors()).toEqual([]);
  });
});
