import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BridgeDaemon } from "../../src/services/bridge/BridgeDaemon";
import { CLIENT_ERROR_MESSAGE_MAX_CHARS } from "../../src/services/bridge/clientErrors";
import { PaneStreamHub } from "../../src/services/bridge/PaneStreamHub";
import { PairingFlow } from "../../src/services/bridge/PairingFlow";
import { PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION } from "../../src/services/bridge/wireProtocol";
import { WORKSPACE_SNAPSHOT_FIXTURE } from "../../protocol-fixtures/fixtures";
import { LogService } from "../../src/services/LogService";

/**
 * What the LAN bridge tells a peer, over a real TLS WebSocket.
 *
 * Two rules are pinned here. A peer that has not authenticated is not told
 * which project the host has open. And when the host fails, a client is told
 * a fixed code and a fixed, bounded message: text raised by a provider, an
 * executor or the file system stays in the host's own log.
 *
 * Credentials are synthetic and live in memory; nothing here reads or writes
 * a real device file.
 */

/** A name no fixture, default or wire constant contains. */
const PROJECT_NAME = "zq-private-project";
/** Stands in for an absolute path or tool output carried by a host error. */
const HOST_DETAIL = "/synthetic/host/detail/zq-marker.json";
const KNOWN_TOKEN = "synthetic-device-token";

class FakeTokenStore {
  records: any[] = [];
  validateError: Error | null = null;
  touchError: Error | null = null;
  async list() { return this.records.slice(); }
  async issue(clientId: string, clientName: string) {
    const rec = {
      token: "synthetic-issued-" + this.records.length,
      clientId, clientName,
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    this.records.push(rec);
    return rec;
  }
  async revoke(token: string) {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.token !== token);
    return this.records.length !== before;
  }
  async touch() {
    if (this.touchError) throw this.touchError;
  }
  async validate(token: string) {
    if (this.validateError) throw this.validateError;
    return this.records.find((r) => r.token === token) ?? null;
  }
}

class QuietHub extends PaneStreamHub {
  override start(): void {}
  override stop(): void {}
  override async sendInput(): Promise<void> {}
}

let running: BridgeDaemon[] = [];
let clients: WebSocket[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of clients) {
    try { c.close(); } catch { /* already gone */ }
  }
  clients = [];
  await Promise.all(running.map((d) => d.stop().catch(() => {})));
  running = [];
});

function knownDevice() {
  return {
    token: KNOWN_TOKEN,
    clientId: "c",
    clientName: "c",
    pairedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
}

function startDaemon(overrides: Record<string, unknown> = {}) {
  const tokens = new FakeTokenStore();
  tokens.records = [knownDevice()];
  const pairing = new PairingFlow();
  const daemon = new BridgeDaemon({
    serverId: "test-srv",
    serverName: "test-host",
    projectName: PROJECT_NAME,
    sessionName: "test-session",
    hubFactory: () => new QuietHub("test-session"),
    paneProvider: () => [],
    projectProvider: () => [{ id: "project-1", displayName: PROJECT_NAME, attentionCount: 0 }],
    ritualProvider: () => [],
    launchRitual: async () => {},
    tokenStore: tokens as any,
    pairingFlow: pairing,
    ...overrides,
  } as any);
  running.push(daemon);
  return { daemon, tokens, pairing };
}

/** Connect and keep every frame the server sends, both parsed and as sent. */
async function connect(port: number) {
  const socket = new WebSocket(`wss://127.0.0.1:${port}`, { rejectUnauthorized: false });
  clients.push(socket);
  const messages: any[] = [];
  const raw: string[] = [];
  socket.on("message", (data, isBinary) => {
    if (isBinary) return;
    const text = data.toString("utf8");
    raw.push(text);
    messages.push(JSON.parse(text));
  });
  socket.on("error", () => { /* surfaced through the awaited predicate */ });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  let pings = 0;
  const client = {
    socket,
    messages,
    raw,
    send: (msg: unknown) => socket.send(JSON.stringify(msg)),
    sendText: (text: string) => socket.send(text),
    async until(predicate: () => boolean, label: string, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label}; saw ${JSON.stringify(messages)}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    /**
     * Frames are handled in order, so the pong for a ping sent now arrives
     * after the answer to everything sent before it.
     */
    async settle() {
      pings += 1;
      const token = `settle-${pings}`;
      client.send({ type: "ping", payload: { token } });
      await client.until(
        () => messages.some((m) => m.type === "pong" && m.payload.token === token),
        `pong ${token}`,
      );
    },
    errors: () => messages.filter((m) => m.type === "error").map((m) => m.payload),
    controlErrors: () => messages
      .filter((m) => m.type === "control" && m.payload.type === "error")
      .map((m) => m.payload),
  };
  return client;
}

type Client = Awaited<ReturnType<typeof connect>>;

function hello(token: string | null, protocolVersion: number = PROTOCOL_VERSION) {
  return { type: "hello", payload: { clientId: "c", clientName: "c", protocolVersion, token } };
}

async function connectAuthenticated(port: number): Promise<Client> {
  const client = await connect(port);
  client.send(hello(KNOWN_TOKEN));
  await client.settle();
  return client;
}

function welcomes(client: Client) {
  return client.messages.filter((m) => m.type === "welcome").map((m) => m.payload);
}

function expectNoHostDetail(client: Client) {
  for (const frame of client.raw) {
    expect(frame).not.toContain(HOST_DETAIL);
    expect(frame).not.toContain("zq-marker");
  }
}

function spyOnErrorLog() {
  return vi.spyOn(LogService.getInstance(), "error").mockImplementation(() => {});
}

function loggedDetail(spy: ReturnType<typeof spyOnErrorLog>): string {
  return spy.mock.calls
    .map((call) => `${String(call[0])} ${call[3] instanceof Error ? call[3].message : ""}`)
    .join("\n");
}

describe("LAN bridge: what a peer that has not authenticated is told", () => {
  it("withholds the project name from the welcome sent on connect", async () => {
    const { daemon } = startDaemon();
    const { port } = await daemon.start();
    const client = await connect(port);
    await client.settle();

    expect(welcomes(client)).toEqual([{
      serverId: "test-srv",
      serverName: "test-host",
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      projectName: null,
      supportedVersions: [LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION],
    }]);
  });

  it("withholds it from the v3 welcome, with no token and with one the host does not know", async () => {
    const { daemon } = startDaemon();
    const { port } = await daemon.start();

    const noToken = await connect(port);
    noToken.send(hello(null));
    await noToken.settle();
    const wrongToken = await connect(port);
    wrongToken.send(hello("synthetic-unknown-token"));
    await wrongToken.settle();

    for (const client of [noToken, wrongToken]) {
      expect(welcomes(client).map((w) => w.protocolVersion))
        .toEqual([LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION]);
      expect(welcomes(client).map((w) => w.projectName)).toEqual([null, null]);
    }
    expect(wrongToken.errors()).toEqual([{ code: "invalid_token", message: "token not recognized" }]);
  });

  it("sends it in no frame before authentication, whatever the peer asks for", async () => {
    const { daemon, pairing } = startDaemon({
      workspaceProvider: () => structuredClone(WORKSPACE_SNAPSHOT_FIXTURE.workspace),
    });
    const { port } = await daemon.start();
    const client = await connect(port);

    client.send(hello(null));
    const window = pairing.open();
    client.send({
      type: "pair",
      payload: { code: window.code === "000000" ? "111111" : "000000", clientId: "c", clientName: "c" },
    });
    client.send({ type: "listProjects", payload: {} });
    client.send({ type: "listPanes", payload: {} });
    client.send({ type: "listRituals", payload: { projectId: null } });
    client.send({ type: "subscribePane", payload: { paneId: "%1" } });
    client.send({ type: "launchRitual", payload: { projectId: "project-1", ritualId: "r", params: {} } });
    client.send({ type: "control", payload: { type: "workspace.snapshot", requestId: "pre-auth" } });
    daemon.notifyWorkspaceChanged();
    await client.settle();
    await client.settle();

    expect(client.raw.length).toBeGreaterThan(6);
    for (const frame of client.raw) expect(frame).not.toContain(PROJECT_NAME);
    expect(client.messages.some((m) => m.type === "projectList")).toBe(false);
  });

  it("does not tell an unauthenticated peer while an authenticated one is connected", async () => {
    const { daemon } = startDaemon();
    const { port } = await daemon.start();
    const paired = await connectAuthenticated(port);
    const [first, second] = await Promise.all([connect(port), connect(port)]);
    first.send(hello(null));
    second.send(hello("synthetic-unknown-token"));

    paired.send({ type: "listProjects", payload: {} });
    await Promise.all([paired.settle(), first.settle(), second.settle()]);

    expect(paired.messages.find((m) => m.type === "projectList")?.payload)
      .toEqual([{ id: "project-1", displayName: PROJECT_NAME, attentionCount: 0 }]);
    for (const client of [first, second]) {
      for (const frame of client.raw) expect(frame).not.toContain(PROJECT_NAME);
    }
  });

  it("still withholds it after the bridge is stopped and started again", async () => {
    const options = { serverId: "restart-srv" };
    const before = startDaemon(options);
    const first = await connect((await before.daemon.start()).port);
    await first.settle();
    await before.daemon.stop();

    const after = startDaemon(options);
    const second = await connect((await after.daemon.start()).port);
    second.send(hello(null));
    await second.settle();

    for (const client of [first, second]) {
      expect(welcomes(client).every((w) => w.projectName === null)).toBe(true);
      for (const frame of client.raw) expect(frame).not.toContain(PROJECT_NAME);
    }
  });

  it("says nothing about the device store when it cannot be read during hello", async () => {
    const { daemon, tokens } = startDaemon();
    tokens.validateError = new Error(`EACCES: permission denied, open '${HOST_DETAIL}'`);
    const { port } = await daemon.start();
    const client = await connect(port);

    client.send(hello(KNOWN_TOKEN));
    await client.settle();

    expect(client.errors()).toEqual([{ code: "parse_failed", message: "frame rejected" }]);
    expectNoHostDetail(client);
    for (const frame of client.raw) expect(frame).not.toContain(PROJECT_NAME);
  });
});

describe("LAN bridge: what an authenticated client is told when a request fails", () => {
  it("answers a frame that is not JSON without quoting it", async () => {
    const { daemon } = startDaemon();
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.sendText(`{"type":"listPanes","payload":{"zq-marker":"${HOST_DETAIL}"`);
    await client.settle();

    expect(client.errors()).toEqual([{ code: "parse_failed", message: "frame could not be parsed" }]);
    expectNoHostDetail(client);
  });

  it("does not reflect a mistyped field back, however large", async () => {
    const { daemon } = startDaemon();
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: { "zq-marker": "x".repeat(200_000) }, payload: {} });
    await client.settle();

    expect(client.errors()).toEqual([{ code: "parse_failed", message: "frame could not be parsed" }]);
    expect(client.raw.every((frame) => frame.length < 1024)).toBe(true);
    expectNoHostDetail(client);
  });

  it("keeps a provider's error text on the host and logs it there", async () => {
    const log = spyOnErrorLog();
    const { daemon } = startDaemon({
      paneProvider: () => {
        throw new Error(`ENOENT: no such file or directory, open '${HOST_DETAIL}'`);
      },
    });
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "listPanes", payload: {} });
    await client.settle();

    expect(client.errors()).toEqual([{ code: "parse_failed", message: "request could not be handled" }]);
    expectNoHostDetail(client);
    expect(loggedDetail(log)).toContain(HOST_DETAIL);
  });

  it("keeps a device-store failure on the host once the token has been accepted", async () => {
    const log = spyOnErrorLog();
    const { daemon, tokens } = startDaemon();
    tokens.touchError = new Error(`ENOSPC: no space left on device, write '${HOST_DETAIL}'`);
    const { port } = await daemon.start();
    const client = await connect(port);

    client.send(hello(KNOWN_TOKEN));
    await client.settle();

    expect(client.errors()).toEqual([{ code: "parse_failed", message: "request could not be handled" }]);
    expectNoHostDetail(client);
    expect(loggedDetail(log)).toContain(HOST_DETAIL);
  });

  it("reports a failed ritual launch without the launcher's error text", async () => {
    const log = spyOnErrorLog();
    const ritual = { id: "ritual.solo", displayName: "Solo", description: "One pane", scope: "builtIn", projectId: null };
    const { daemon } = startDaemon({
      ritualProvider: () => [ritual],
      launchRitual: async () => {
        throw new Error(`spawn failed: ${HOST_DETAIL}\nstderr: fatal: not a git repository`);
      },
    });
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "launchRitual", payload: { projectId: "project-1", ritualId: "ritual.solo", params: {} } });
    await client.settle();

    expect(client.errors()).toEqual([{ code: "ritual_failed", message: "ritual could not be launched" }]);
    expectNoHostDetail(client);
    for (const frame of client.raw) expect(frame).not.toContain("not a git repository");
    expect(loggedDetail(log)).toContain(HOST_DETAIL);
  });

  it("keeps a failed read of the published rituals on the host", async () => {
    const log = spyOnErrorLog();
    const { daemon } = startDaemon({
      workspaceProvider: async () => {
        throw new Error(`cannot read ${HOST_DETAIL}`);
      },
    });
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "launchRitual", payload: { projectId: "project-1", ritualId: "r", params: {} } });
    await client.settle();

    expect(client.errors()).toEqual([{ code: "ritual_failed", message: "ritual could not be launched" }]);
    expectNoHostDetail(client);
    expect(loggedDetail(log)).toContain(HOST_DETAIL);
  });

  it("still says so in plain words when the ritual is not one the host publishes", async () => {
    const { daemon } = startDaemon();
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "launchRitual", payload: { projectId: "project-1", ritualId: "not-published", params: {} } });
    await client.settle();

    expect(client.errors()).toEqual([{
      code: "ritual_failed",
      message: "ritual is not published by this host project",
    }]);
  });

  it("reports a failed state update after a launch without the provider's error text", async () => {
    const log = spyOnErrorLog();
    const ritual = { id: "ritual.solo", displayName: "Solo", description: "One pane", scope: "builtIn", projectId: null };
    let launched = false;
    const { daemon } = startDaemon({
      ritualProvider: () => [ritual],
      launchRitual: async () => { launched = true; },
      paneProvider: () => {
        throw new Error(`pane state unreadable at ${HOST_DETAIL}`);
      },
    });
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "launchRitual", payload: { projectId: "project-1", ritualId: "ritual.solo", params: {} } });
    await client.settle();

    expect(launched).toBe(true);
    expect(client.errors()).toEqual([{ code: "state_update_failed", message: "state update failed" }]);
    expectNoHostDetail(client);
    expect(loggedDetail(log)).toContain(HOST_DETAIL);
  });

  it("answers a control request the host could not carry out with a fixed message", async () => {
    const log = spyOnErrorLog();
    const { daemon } = startDaemon({
      workspaceProvider: async () => {
        throw new Error(`workspace state unreadable at ${HOST_DETAIL}`);
      },
    });
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "control", payload: { type: "workspace.snapshot", requestId: "snapshot-1" } });
    await client.settle();

    expect(client.controlErrors()).toEqual([{
      type: "error",
      requestId: "snapshot-1",
      code: "internal_error",
      message: "control request failed",
    }]);
    expectNoHostDetail(client);
    expect(loggedDetail(log)).toContain(HOST_DETAIL);
  });

  it("keeps the gateway's own refusals, cut to a bounded length", async () => {
    const { daemon } = startDaemon({
      workspaceProvider: () => structuredClone(WORKSPACE_SNAPSHOT_FIXTURE.workspace),
    });
    const { port } = await daemon.start();
    const client = await connectAuthenticated(port);

    client.send({ type: "control", payload: { type: "panes.attach", requestId: "attach-1" } });
    client.send({
      type: "control",
      payload: { type: `not.a.command.${"x".repeat(100_000)}`, requestId: "unsupported-1" },
    });
    await client.settle();

    const [missingField, unsupported] = client.controlErrors();
    expect(missingField).toEqual({
      type: "error",
      requestId: "attach-1",
      code: "invalid_control_request",
      message: "id must be a non-empty string",
    });
    expect(unsupported.requestId).toBe("unsupported-1");
    expect(unsupported.code).toBe("command_not_supported");
    expect(unsupported.message.startsWith("mobile control command is not supported yet: not.a.command.")).toBe(true);
    expect(unsupported.message.length).toBeLessThanOrEqual(CLIENT_ERROR_MESSAGE_MAX_CHARS);
  });

  it("gives each client only the answer to its own failed request", async () => {
    const log = spyOnErrorLog();
    let fail = true;
    const { daemon } = startDaemon({
      paneProvider: () => {
        if (fail) throw new Error(`unreadable ${HOST_DETAIL}`);
        return [];
      },
    });
    const { port } = await daemon.start();
    const [failing, healthy] = await Promise.all([connectAuthenticated(port), connectAuthenticated(port)]);

    failing.send({ type: "listPanes", payload: {} });
    await failing.settle();
    fail = false;
    healthy.send({ type: "listPanes", payload: {} });
    await healthy.settle();

    expect(failing.errors()).toEqual([{ code: "parse_failed", message: "request could not be handled" }]);
    expect(healthy.errors()).toEqual([]);
    expect(healthy.messages.find((m) => m.type === "paneList")?.payload).toEqual([]);
    expectNoHostDetail(failing);
    expectNoHostDetail(healthy);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
