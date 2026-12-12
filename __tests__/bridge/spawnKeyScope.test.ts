import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BridgeDaemon } from "../../src/services/bridge/BridgeDaemon";
import { deviceVerifier } from "../../src/services/bridge/TokenStore";
import { PaneStreamHub } from "../../src/services/bridge/PaneStreamHub";
import { PROTOCOL_VERSION } from "../../src/services/bridge/wireProtocol";
import { WORKSPACE_SNAPSHOT_FIXTURE } from "../../protocol-fixtures/fixtures";

/**
 * Spawn idempotency keys across paired devices, over a real TLS WebSocket.
 *
 * A key is chosen by the client. The rule pinned here is that it means
 * something only together with the device that sent it: a second paired
 * device that sends the same key gets its own pane, not the first device's,
 * and learns nothing about what the first device did.
 *
 * Tokens are synthetic and held in memory; no device file is read or written.
 */

const DEVICE_A = "synthetic-device-a";
const DEVICE_B = "synthetic-device-b";

/** A device as the production store hands it out: named by its verifier, with no token. */
function withoutToken(record: any) {
  const { token, ...device } = record;
  return { ...device, verifier: deviceVerifier(token) };
}

class FakeTokenStore {
  records: any[] = [];
  readonly migrationFailure = null;
  async migrate() { return { migrated: 0, failure: null }; }
  async list() { return this.records.map(withoutToken); }
  async issue() { throw new Error("unused"); }
  async revoke(verifier: string) {
    const before = this.records.length;
    this.records = this.records.filter((r) => deviceVerifier(r.token) !== verifier);
    return this.records.length !== before;
  }
  async touch() {}
  async validate(token: string) {
    const rec = this.records.find((r) => r.token === token);
    return rec ? withoutToken(rec) : null;
  }
}

class QuietHub extends PaneStreamHub {
  override start(): void {}
  override stop(): void {}
  override async sendInput(): Promise<void> {}
}

function device(token: string) {
  return {
    token,
    clientId: "c",
    clientName: "c",
    pairedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
}

let running: BridgeDaemon[] = [];
let clients: WebSocket[] = [];

afterEach(async () => {
  for (const c of clients) {
    try { c.close(); } catch { /* already gone */ }
  }
  clients = [];
  await Promise.all(running.map((d) => d.stop().catch(() => {})));
  running = [];
});

/** A daemon whose spawn executor counts its calls and numbers its panes. */
function startDaemon(tokens = new FakeTokenStore(), spawned: unknown[] = [], hold?: Promise<void>) {
  if (tokens.records.length === 0) tokens.records = [device(DEVICE_A), device(DEVICE_B)];
  const daemon = new BridgeDaemon({
    serverId: "test-srv",
    serverName: "test-host",
    projectName: "psyche",
    sessionName: "test-session",
    hubFactory: () => new QuietHub("test-session"),
    paneProvider: () => [],
    projectProvider: () => [],
    workspaceProvider: () => WORKSPACE_SNAPSHOT_FIXTURE.workspace,
    ritualProvider: () => [],
    launchRitual: async () => {},
    tokenStore: tokens as any,
  } as any);
  daemon.setMobilePaneExecutors({
    spawn: async (request) => {
      spawned.push(request);
      const id = `%${900 + spawned.length}`;
      await hold;
      return { id };
    },
    kill: async () => {},
    updateMeta: async () => {},
    launchRitual: async () => {},
  });
  running.push(daemon);
  return { daemon, tokens, spawned };
}

async function connectAs(port: number, token: string) {
  const socket = new WebSocket(`wss://127.0.0.1:${port}`, { rejectUnauthorized: false });
  clients.push(socket);
  const messages: any[] = [];
  socket.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString("utf8")));
  });
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  let pings = 0;
  const client = {
    messages,
    send: (msg: unknown) => socket.send(JSON.stringify(msg)),
    /** Frames are handled in order, so this pong follows every earlier answer. */
    async settle() {
      pings += 1;
      const marker = `settle-${pings}`;
      client.send({ type: "ping", payload: { token: marker } });
      const deadline = Date.now() + 5000;
      while (!messages.some((m) => m.type === "pong" && m.payload.token === marker)) {
        if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(messages)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    control: () => messages.filter((m) => m.type === "control").map((m) => m.payload),
    async spawn(requestId: string, extra: Record<string, unknown> = {}) {
      const project = WORKSPACE_SNAPSHOT_FIXTURE.workspace.projects[0];
      client.send({
        type: "control",
        payload: {
          type: "panes.spawn",
          requestId,
          idempotencyKey: "shared-key",
          kind: "agent",
          projectId: project.id,
          cwd: project.root,
          ...extra,
        },
      });
      await client.settle();
      return client.control().find((m) => m.requestId === requestId);
    },
  };
  client.send({
    type: "hello",
    payload: { clientId: "c", clientName: "c", protocolVersion: PROTOCOL_VERSION, token },
  });
  await client.settle();
  return client;
}

describe("LAN bridge: a spawn key belongs to the device that sent it", () => {
  it("spawns a pane for each of two paired devices that send the same key and launch", async () => {
    const { daemon, spawned } = startDaemon();
    const { port } = await daemon.start();
    const a = await connectAs(port, DEVICE_A);
    const b = await connectAs(port, DEVICE_B);

    const first = await a.spawn("a-1");
    const second = await b.spawn("b-1");

    expect(first).toMatchObject({ type: "panes.spawn.result", id: "%901" });
    expect(second).toMatchObject({ type: "panes.spawn.result", id: "%902" });
    expect(spawned).toHaveLength(2);
  });

  it("does not answer a second device with a conflict for a key the first one used", async () => {
    const { daemon, spawned } = startDaemon();
    const { port } = await daemon.start();
    const a = await connectAs(port, DEVICE_A);
    const b = await connectAs(port, DEVICE_B);

    await a.spawn("a-1");
    const second = await b.spawn("b-1", { title: "a different launch" });

    expect(second).toMatchObject({ type: "panes.spawn.result", id: "%902" });
    expect(spawned).toHaveLength(2);
  });

  it("replays a device's own spawn when it retries after reconnecting", async () => {
    const { daemon, spawned } = startDaemon();
    const { port } = await daemon.start();
    const a = await connectAs(port, DEVICE_A);
    const first = await a.spawn("a-1");
    clients.pop()!.close();

    const again = await connectAs(port, DEVICE_A);
    const retry = await again.spawn("a-retry");
    const b = await connectAs(port, DEVICE_B);
    const other = await b.spawn("b-1");

    expect(retry).toMatchObject({ type: "panes.spawn.result", id: first.id });
    expect(other).toMatchObject({ type: "panes.spawn.result", id: "%902" });
    expect(spawned).toHaveLength(2);
  });

  it("keeps two devices apart when their spawns are in flight together", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const { daemon, spawned } = startDaemon(new FakeTokenStore(), [], hold);
    const { port } = await daemon.start();
    const a = await connectAs(port, DEVICE_A);
    const a2 = await connectAs(port, DEVICE_A);
    const b = await connectAs(port, DEVICE_B);

    const answers = Promise.all([a.spawn("a-1"), a2.spawn("a-2"), b.spawn("b-1")]);
    // Both launches are running and neither has answered: a third would have
    // started by now if the second connection of device A were not joined.
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawned).toHaveLength(2);
    release();
    const [one, two, three] = await answers;

    expect(spawned).toHaveLength(2);
    expect(one.id).toBe(two.id);
    expect(three.id).not.toBe(one.id);
  });

  it("gives the gateway a scope that is neither the token nor the name the device is revoked by", async () => {
    const { daemon } = startDaemon();
    const gateway = (daemon as unknown as { mobileGateway: { handle: (request: unknown, context: { deviceScope: string }) => Promise<unknown> } }).mobileGateway;
    const scopes: string[] = [];
    const handle = gateway.handle.bind(gateway);
    gateway.handle = (request, context) => {
      scopes.push(context.deviceScope);
      return handle(request, context);
    };
    const { port } = await daemon.start();

    await (await connectAs(port, DEVICE_A)).spawn("a-1");
    await (await connectAs(port, DEVICE_A)).spawn("a-2");
    await (await connectAs(port, DEVICE_B)).spawn("b-1");

    expect(scopes).toHaveLength(3);
    for (const scope of scopes) expect(scope).toMatch(/^[0-9a-f]{64}$/);
    // One device, one scope, on every connection; another device, another.
    expect(scopes[1]).toBe(scopes[0]);
    expect(scopes[2]).not.toBe(scopes[0]);
    for (const device of [DEVICE_A, DEVICE_B]) {
      expect(scopes).not.toContain(device);
      expect(scopes).not.toContain(deviceVerifier(device));
    }
  });

  it("drops what a revoked device left behind", async () => {
    const { daemon, tokens, spawned } = startDaemon();
    const { port } = await daemon.start();
    const a = await connectAs(port, DEVICE_A);
    await a.spawn("a-1");

    expect(await daemon.revokeDevice(deviceVerifier(DEVICE_A))).toBe(true);
    // Real tokens are random and never issued twice. Putting the record back
    // is the only way to look, from outside, at what was remembered for it.
    tokens.records.push(device(DEVICE_A));
    const again = await connectAs(port, DEVICE_A);
    const after = await again.spawn("a-2");

    expect(after).toMatchObject({ type: "panes.spawn.result", id: "%902" });
    expect(spawned).toHaveLength(2);
  });

  it("remembers keys in memory only: a retry after the cockpit restarts spawns again", async () => {
    const tokens = new FakeTokenStore();
    const spawned: unknown[] = [];
    const first = startDaemon(tokens, spawned);
    const started = await first.daemon.start();
    await (await connectAs(started.port, DEVICE_A)).spawn("a-1");
    clients.pop()!.close();
    await first.daemon.stop();

    const second = startDaemon(tokens, spawned);
    const restarted = await second.daemon.start();
    const retry = await (await connectAs(restarted.port, DEVICE_A)).spawn("a-retry");

    // Stated in docs/BRIDGE-SECURITY.md as a limit, and pinned so that a
    // change to it is a decision and not an accident.
    expect(retry).toMatchObject({ type: "panes.spawn.result", id: "%902" });
    expect(spawned).toHaveLength(2);
  });
});
