import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { loadOrCreateTLS, TLSMaterial } from "./TLSCertificate.js";
import { WSSListener, type WSSListenerOptions } from "./WSSListener.js";
import { CLOSE_POLICY_VIOLATION, PRE_AUTH_ERRORS, isWellFormedHello } from "./PreAuthGate.js";
import { Session } from "./Session.js";
import {
  CLIENT_ERRORS,
  CONTROL_INTERNAL_ERROR_MESSAGE,
  ClientVisibleError,
  boundedClientMessage,
  classifyForHostLog,
} from "./clientErrors.js";
import {
  MobileControlGateway,
  MobileControlGatewayError,
  type MobileAttachedStream,
  type MobileControlGatewayContext,
} from "./MobileControlGateway.js";
import {
  ClientMessage,
  MobileControlRequest,
  MobileControlResponse,
  PaneSnapshot,
  Project,
  Ritual,
  LEGACY_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  isSupportedProtocolVersion,
} from "./wireProtocol.js";
import { PaneStreamHub } from "./PaneStreamHub.js";
import { TokenStore, DeviceRecord, deviceVerifier } from "./TokenStore.js";
import { BridgeStateError } from "./readStateFile.js";
import { PairingFlow } from "./PairingFlow.js";
import { BridgeBonjour } from "./BridgeBonjour.js";
import { isTmuxPaneId } from "../../utils/tmuxTarget.js";
import type { PaneSpawnResult } from "../../daemon/protocol.js";
import type { MobilePaneSpawnRequest } from "./wireProtocol.js";
import type { ActionResult, PaneAction } from "../../actions/types.js";

/**
 * Two visible terminals is what the mobile workspace renders; the extra
 * headroom covers a reattach landing before the old stream is detached.
 */
const MAX_CONTROL_STREAMS_PER_CONNECTION = 4;

/** Pane mutations the TUI performs on the daemon's behalf. */
export interface MobilePaneExecutors {
  spawn: (request: MobilePaneSpawnRequest) => Promise<PaneSpawnResult>;
  kill: (paneId: string) => Promise<void>;
  updateMeta: (paneId: string, meta: { title?: string; agent?: string }) => Promise<void>;
  launchRitual: (
    projectId: string,
    ritualId: string,
    params: Record<string, string>,
  ) => Promise<void>;
}

export interface MobileActionExecutorInput {
  paneId: string;
  actionId: PaneAction;
}

export type MobileActionExecutor = (input: MobileActionExecutorInput) => Promise<ActionResult>;
import { decodeBase64Payload } from "../../utils/base64.js";
import { LogService } from "../LogService.js";
import {
  hasPublishedRitual,
  hasPublishedTmuxBackedPane,
  publishedTmuxBackedPaneIds,
  type ReadonlyWorkspaceSnapshot,
} from "../../workspace/snapshot.js";

/**
 * How long a cached v2 pane scope is trusted without a workspace-change
 * notification. Notifications invalidate it immediately; this only bounds how
 * long a change the host forgot to announce can go unseen.
 */
export const LEGACY_PANE_SCOPE_TTL_MS = 1000;

export interface BridgeDaemonOptions {
  serverId?: string;
  serverName?: string;
  projectName?: string | null;
  paneProvider: () => PaneSnapshot[];
  projectProvider: () => Project[];
  /** Canonical source for legacy list requests when the host exposes it. */
  workspaceProvider?: () => ReadonlyWorkspaceSnapshot | Promise<ReadonlyWorkspaceSnapshot>;
  sessionName: string;  // required
  hubFactory?: (sessionName: string) => PaneStreamHub;  // for tests
  ritualProvider: (projectId: string | null) => Ritual[];
  launchRitual: (projectId: string, ritualId: string, params: Record<string, string>) => Promise<void>;
  tokenStore?: TokenStore;       // for tests; production creates a fresh one
  pairingFlow?: PairingFlow;     // for tests; same
  bonjourFactory?: () => Pick<BridgeBonjour, "publish" | "stop">;
  /**
   * Pre-authentication limit overrides and a timer source, for tests.
   * Production passes nothing and runs with `DEFAULT_PRE_AUTH_LIMITS`.
   */
  listenerOptions?: WSSListenerOptions;
}

/** Distinct kinds of host failure counted separately before they share one count. */
const MAX_HOST_FAILURE_KINDS = 64;
/** A kind of host failure not logged for this long is logged again, whatever its count. */
const HOST_FAILURE_QUIET_MS = 60_000;

/** A loggable label for a scope-read failure: the error's class name, nothing it carries. */
function classifyScopeError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : "unknown";
}

/** The v3 `unknown_pane` refusal, reused verbatim so v2 leaks no more than v3. */
export const BRIDGE_NOT_RUNNING_MESSAGE =
  "The bridge is not running, so no device can pair. "
  + "Fix what it reported when it started, then restart the cockpit.";

/**
 * What the mobile gateway knows a paired device by. It is a digest of the
 * verifier the device file holds for the device: the gateway keys what it
 * remembers by this, and neither holds a credential nor the name the device
 * is revoked by. It is the same on every connection the device makes, and a
 * new pairing gets a new one. A session that authenticated as no device gets
 * the empty scope, which the gateway refuses to remember anything for.
 */
function deviceScopeFor(verifier: string | null): string {
  if (!verifier) return "";
  return createHash("sha256")
    .update("psyche-bridge-device-scope\0")
    .update(verifier, "utf8")
    .digest("hex");
}

function sendUnpublishedPaneError(s: Session): void {
  s.send({ type: "error", payload: { code: "unknown_pane", message: "pane is not published by this host" } });
}

export class BridgeDaemon {
  private listener?: WSSListener;
  private listeningPort?: number;
  private tls?: TLSMaterial;
  private hub?: PaneStreamHub;
  private mobilePaneExecutors?: MobilePaneExecutors;
  private mobileActionExecutor?: MobileActionExecutor;
  private bonjour?: Pick<BridgeBonjour, "publish" | "stop">;
  private paneSubscribers = new Map<string, Set<Session>>();
  private tokens: TokenStore;
  private pairing: PairingFlow;
  private ritualLauncher: ((projectId: string, ritualId: string, params: Record<string, string>) => Promise<void>) | null = null;
  private readonly mobileGateway?: MobileControlGateway;
  private workspaceSequence = 0;
  private lastBroadcastWorkspaceRevision: number | undefined;
  private closedPaneBufferCandidates = new Set<string>();
  private workspaceOperationQueue: Promise<void> = Promise.resolve();
  private workspaceBroadcastInFlight = false;
  private workspaceBroadcastPending = false;
  /** Bumped by every workspace-change notification; stales the pane scope. */
  private workspaceGeneration = 0;
  /** Occurrences of each kind of host failure, for `logHostFailure`. */
  private readonly hostFailureCounts = new Map<string, { count: number; loggedAt: number }>();
  /** Published tmux pane ids from the most recent workspace read. */
  private legacyPaneScope: { paneIds: ReadonlySet<string>; generation: number; readAt: number } | null = null;
  readonly serverId: string;
  readonly serverName: string;

  constructor(private opts: BridgeDaemonOptions) {
    this.serverId = opts.serverId ?? randomUUID();
    this.serverName = opts.serverName ?? hostname();
    this.tokens = opts.tokenStore ?? new TokenStore();
    this.pairing = opts.pairingFlow ?? new PairingFlow();
    this.mobileGateway = opts.workspaceProvider
      ? new MobileControlGateway({
        workspaceSnapshot: () => this.readWorkspaceSnapshot(),
        attachPane: (context, paneId, sinceSeq) => this.attachPaneStream(context, paneId, sinceSeq),
        detachPane: (connectionId, streamId) => this.detachPaneStream(connectionId, streamId),
        sendPaneInput: (connectionId, streamId, data) =>
          this.sendPaneStreamInput(connectionId, streamId, data),
        resizePane: (connectionId, streamId, cols, rows) =>
          this.resizePaneStream(connectionId, streamId, cols, rows),
        spawnPane: (request) => this.requireMobileExecutors().spawn(request),
        killPane: (paneId) => this.requireMobileExecutors().kill(paneId),
        updatePaneMeta: (paneId, meta) => this.requireMobileExecutors().updateMeta(paneId, meta),
        launchRitual: (projectId, ritualId, params) =>
          this.requireMobileExecutors().launchRitual(projectId, ritualId, params),
        executeAction: (input) => this.requireActionExecutor()(input),
        // Only reached for a mutation that actually changed state, so a
        // replayed idempotent spawn does not announce a change twice.
        onWorkspaceChanged: () => this.notifyWorkspaceChanged(),
      })
      : undefined;
    this.pairing.on("open", (w: { code: string; expiresAt: Date }) => this.broadcastPairChallenge(w));
  }

  /**
   * Register (or clear) a live ritual launcher from the React UI. The
   * launcher is set after React mounts — after openRitual is available — and
   * cleared on unmount. While null the daemon falls back to the boot-time stub
   * supplied via BridgeDaemonOptions.launchRitual.
   */
  setRitualLauncher(fn: ((projectId: string, ritualId: string, params: Record<string, string>) => Promise<void>) | null): void {
    this.ritualLauncher = fn;
  }

  /** Register the current React-owned action context without rebuilding the gateway. */
  setActionExecutor(executor: MobileActionExecutor | null): void {
    this.mobileActionExecutor = executor ?? undefined;
    if (!executor) this.mobileGateway?.clearActions();
  }

  /**
   * Notify mobile clients after host workspace state changes. This fire-and-
   * forget hook coalesces bursts to one in-flight scan and one pending rescan.
   * Provider failures are logged, and a pending rescan still runs afterward.
   */
  notifyWorkspaceChanged(): void {
    this.workspaceGeneration += 1;
    if (this.workspaceBroadcastInFlight) {
      this.workspaceBroadcastPending = true;
      return;
    }

    this.workspaceBroadcastInFlight = true;
    void this.drainWorkspaceBroadcastNotifications().catch(() => {});
  }

  async start(): Promise<{ port: number; fingerprint: string }> {
    // Read the device list before anything is created or opened. If it is
    // there but unreadable or not a device list, no device could authenticate
    // or pair anyway, and the user has to be told: the bridge does not start,
    // and the file is left exactly as it was found.
    await this.tokens.list();
    this.tls = await loadOrCreateTLS();
    // A list an earlier build wrote holds each device's token as it was
    // issued. It is rewritten here to hold a verifier in its place: after the
    // list and the TLS identity have been read, so that a bridge they stop
    // has not taken a step that cannot be undone, and before anything
    // listens. If the write fails the bridge still starts: the old file is
    // whole, every device in it still authenticates, and the next write of
    // any kind migrates it.
    const migration = await this.tokens.migrate();
    if (migration.failure) {
      LogService.getInstance().warn(this.migrationNotice(migration.failure), 'bridge');
    } else if (migration.migrated > 0) {
      LogService.getInstance().info(
        `bridge device store migrated: ${migration.migrated} device(s) now stored by verifier, not by token`,
        'bridge',
      );
    }
    this.hub = this.opts.hubFactory
      ? this.opts.hubFactory(this.opts.sessionName)
      : new PaneStreamHub(this.opts.sessionName);
    this.hub.start();
    this.listener = new WSSListener(this.tls, {
      onConnection: (s) => this.onConnect(s),
      onClientMessage: (s, m) => this.onMessage(s, m),
      onClose: (s) => this.onSessionClose(s),
      // Transport errors are expected on a LAN listener (peers vanish, wifi
      // drops). They must be observed so they do not crash psyche, but they
      // are not actionable, so they go to the log rather than stdout — this
      // daemon runs inside the Ink TUI, where console output corrupts the
      // rendered frame.
      onServerError: (err) => {
        LogService.getInstance().warn(`bridge transport error: ${err.message}`, 'bridge');
      },
      onClientMessageError: (err, authenticated) =>
        this.logHostFailure(authenticated ? "request" : "request before authentication", err),
      // Without a trace, a device refused by a cap looks like a dead bridge.
      // But whoever causes refusals can cause them at will, so the log is
      // written on the 1st, 2nd, 4th, 8th… refusal only: a million refused
      // connections cost twenty lines.
      onAdmissionRefused: (reason, refusedTotal) => {
        if ((refusedTotal & (refusedTotal - 1)) !== 0) return;
        LogService.getInstance().warn(
          `bridge refused an unauthenticated connection (${reason}); ${refusedTotal} refused since start`,
          'bridge',
        );
      },
    }, this.opts.listenerOptions);
    const { port } = await this.listener.start();
    this.listeningPort = port;
    try {
      this.bonjour = this.opts.bonjourFactory?.() ?? new BridgeBonjour();
      this.bonjour.publish({
        name: this.serverName,
        port,
        serverId: this.serverId,
        fingerprint: this.tls.fingerprint,
      });
    } catch {
      // Bonjour publication is best-effort — networks may be offline,
      // mDNS may be blocked. iOS hostname-resolver path still works.
      this.bonjour = undefined;
    }
    return { port, fingerprint: this.tls.fingerprint };
  }

  async stop() {
    await this.bonjour?.stop().catch(() => {});
    this.hub?.stop();
    const listener = this.listener;
    // Cleared first: no pairing window is opened on a bridge that is stopping.
    this.listener = undefined;
    this.listeningPort = undefined;
    await listener?.stop();
  }

  // ---------------------------------------------------------------------------
  // Public methods for TUI commands
  // ---------------------------------------------------------------------------

  async openPairWindow() {
    // No window on a bridge that is not listening: the code could never be
    // used. And none on a device list that cannot be read: the pairing would
    // take the code, fail to store the device, and leave the host's banner
    // closing as if it had worked.
    if (!this.listener) throw new BridgeStateError(BRIDGE_NOT_RUNNING_MESSAGE);
    await this.tokens.list();
    // Nor while the list is known not to take a write: the migration that
    // failed at start is tried again first, and its failure is the answer.
    if (this.tokens.migrationFailure) {
      const again = await this.tokens.migrate();
      if (again.failure) throw again.failure;
    }
    // Checked after the last wait: the bridge may have stopped meanwhile.
    if (!this.listeningPort || !this.tls) throw new BridgeStateError(BRIDGE_NOT_RUNNING_MESSAGE);
    return { ...this.pairing.open(), port: this.listeningPort, fingerprint: this.tls.fingerprint };
  }

  async listDevices(): Promise<DeviceRecord[]> {
    return this.tokens.list();
  }

  /**
   * Words for the host's user while the device list could not be rewritten
   * without its tokens, or `null`. They hold no path and no token.
   */
  deviceStoreNotice(): string | null {
    const failure = this.tokens.migrationFailure;
    return failure ? this.migrationNotice(failure) : null;
  }

  private migrationNotice(failure: BridgeStateError): string {
    return `${failure.message}: the device list still holds device tokens as issued, until a write of it succeeds`;
  }

  /** Revoke the device the list shows under this verifier. A token given here revokes nothing. */
  async revokeDevice(verifier: string): Promise<boolean> {
    const ok = await this.tokens.revoke(verifier);
    if (!ok) return false;
    this.mobileGateway?.forgetDevice(deviceScopeFor(verifier));
    // Close any live session that authenticated as this device, and any
    // whose hello presented its token and is still waiting on the lookup:
    // that lookup may have read the list from before this revoke (#719).
    if (this.listener) {
      for (const s of this.listener.activeSessions) {
        if (s.verifier === verifier || s.authenticatingVerifier === verifier) s.close("revoked by host");
      }
    }
    return true;
  }

  get pairingEvents(): PairingFlow {
    return this.pairing;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private broadcastPairChallenge(w: { code: string; expiresAt: Date }) {
    if (!this.listener) return;
    for (const s of this.listener.activeSessions) {
      if (s.state === "unauthenticated") {
        s.send({
          type: "pairChallenge",
          payload: { expiresAt: w.expiresAt.toISOString(), codeLength: w.code.length },
        });
      }
    }
  }

  private onConnect(s: Session) {
    this.sendWelcome(s, LEGACY_PROTOCOL_VERSION);
    // If a pair window is already open, send pairChallenge to the new session
    if (this.pairing.isOpen()) {
      const w = this.pairing.peek()!;
      s.send({
        type: "pairChallenge",
        payload: { expiresAt: w.expiresAt.toISOString(), codeLength: w.code.length },
      });
    }
  }

  /**
   * The project name is for authenticated sessions only. Which project a host
   * has open is not something a device that has merely reached the port
   * should learn; the host name beside it is already in the Bonjour advert.
   *
   * The welcome on connect is always sent before authentication, and so is
   * the v3 welcome when the hello carries a token: it goes out ahead of the
   * token lookup. Those carry `null`, which the protocol has always allowed.
   * The one welcome that carries the name is the v3 welcome to a device that
   * paired first and sent its hello afterwards on the same connection. A
   * paired device otherwise reads project names from `projectList`, the pane
   * lists and the workspace snapshot, all of which require authentication.
   */
  private sendWelcome(s: Session, protocolVersion: typeof LEGACY_PROTOCOL_VERSION | typeof PROTOCOL_VERSION) {
    s.send({
      type: "welcome",
      payload: {
        serverId: this.serverId,
        serverName: this.serverName,
        protocolVersion,
        projectName: s.state === "authenticated" ? this.opts.projectName ?? null : null,
        supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
      },
    });
  }

  /**
   * Note on the host that something failed which a client was told about only
   * in fixed words. `what` is a fixed label. The log gets the failure's class
   * and errno name, never its message or stack: those can hold private paths
   * and tool output, and the log can be copied out of the cockpit. The one
   * exception is a `BridgeStateError`, whose message the bridge wrote.
   *
   * A client that keeps sending while the host is degraded would otherwise
   * write one entry per frame and push everything else out of the log, so
   * each kind of failure is written on its 1st, 2nd, 4th, 8th… occurrence.
   * Since the entry is the only sign of the failure on the host, a kind is
   * also written whenever its last entry is a minute old, so a later failure
   * is not lost behind an old count.
   *
   * At most `MAX_HOST_FAILURE_KINDS` kinds are counted separately. Past that,
   * new kinds are counted and named together as "other kinds".
   *
   * Never throws: the caller is on a path that has already failed once.
   */
  private logHostFailure(what: string, error: unknown): void {
    try {
      // A BridgeStateError's message is written by the bridge for the host's
      // user and holds no path, so it is the one message that is logged: it
      // says which file is wrong and what to do about it.
      let kind = error instanceof BridgeStateError ? error.message : classifyForHostLog(error);
      let key = `${what}|${kind}`;
      if (!this.hostFailureCounts.has(key) && this.hostFailureCounts.size >= MAX_HOST_FAILURE_KINDS) {
        kind = "other kinds";
        key = `${what}|${kind}`;
      }
      const now = Date.now();
      const entry = this.hostFailureCounts.get(key) ?? { count: 0, loggedAt: 0 };
      entry.count += 1;
      this.hostFailureCounts.set(key, entry);
      const { count } = entry;
      const due = (count & (count - 1)) === 0 || now - entry.loggedAt >= HOST_FAILURE_QUIET_MS;
      if (!due) return;
      entry.loggedAt = now;
      LogService.getInstance().error(
        count === 1
          ? `bridge ${what} failed (${kind})`
          : `bridge ${what} failed (${kind}); ${count} such failures since start`,
        "bridge",
      );
    } catch {
      // A failing log sink must not turn a handled failure into an unhandled one.
    }
  }

  private async onMessage(s: Session, m: ClientMessage) {
    switch (m.type) {
      case "hello": {
        // One hello per connection, and only a well-formed one. A second
        // hello would otherwise be a free token lookup per frame before
        // authentication, and a way to rewrite an authenticated session's
        // identity and protocol version after it.
        if (s.helloReceived || !isWellFormedHello(m.payload)) {
          this.rejectHello(s);
          return;
        }
        if (!isSupportedProtocolVersion(m.payload.protocolVersion)) {
          s.close(
            `protocol mismatch: client=${String(m.payload.protocolVersion)} supported=${SUPPORTED_PROTOCOL_VERSIONS.join(",")}`
          );
          return;
        }
        s.helloReceived = true;
        s.clientId = m.payload.clientId;
        s.clientName = m.payload.clientName;
        s.protocolVersion = m.payload.protocolVersion;
        if (m.payload.protocolVersion === PROTOCOL_VERSION) {
          this.sendWelcome(s, PROTOCOL_VERSION);
        }
        if (m.payload.token) {
          // The lookup can read the device list from before a revoke wrote
          // it. Recorded first, so that revoke can close this session while
          // the lookup is still in flight (#719). Revoke finds a device by its
          // verifier, so that is what is recorded, never the token.
          s.authenticatingVerifier = deviceVerifier(m.payload.token);
          let rec: DeviceRecord | null;
          try {
            rec = await this.tokens.validate(m.payload.token);
          } catch (error) {
            s.authenticatingVerifier = null;
            throw error;
          }
          // The connection can be refused by the authentication deadline, be
          // closed by a revoke, or simply drop, while the lookup is in
          // flight. It stays as it is: marking it authenticated now would
          // exempt a closing socket from the limits that apply to it.
          if (s.rejected || !s.isOpen()) {
            s.authenticatingVerifier = null;
            return;
          }
          if (rec) {
            s.state = "authenticated";
            // What the device file knows the device by, and what revocation
            // looks for. Set before the in-flight mark is cleared, so a revoke
            // always finds the session by one or the other. The token itself
            // is kept nowhere from here on.
            s.verifier = rec.verifier;
            s.authenticatingVerifier = null;
            try {
              await this.tokens.touch(rec.verifier);
            } catch (error) {
              // While the list could not be migrated it takes no write, and
              // this one would fail for every device at every `hello`. The
              // device is authenticated all the same and is not sent an
              // error for it: the bridge started on the promise that no
              // device is dropped. Otherwise a failed write is reported to
              // the device as before.
              if (!this.tokens.migrationFailure) throw error;
              this.logHostFailure("record of when a device was last seen", error);
            }
          } else {
            s.authenticatingVerifier = null;
            s.send({ type: "error", payload: { code: "invalid_token", message: "token not recognized" } });
            // session stays unauthenticated; caller may then run :pair on the Mac and retry
          }
        }
        // No token + no pair window keeps the session unauthenticated; only ping/pair remain available.
        return;
      }
      case "pair": {
        // The flow reports the outcome directly. Inferring it from isOpen()
        // before and after cannot separate "budget exhausted" from "already
        // expired" — both end closed — and would tell a user who merely idled
        // that someone is guessing at their code.
        const outcome = this.pairing.attempt(m.payload.code);
        if (outcome !== "accepted") {
          s.send({ type: "pairRejected", payload: { reason: outcome } });
          return;
        }
        const issued = await this.tokens.issue(m.payload.clientId, m.payload.clientName);
        // The connection can be refused by the authentication deadline, or
        // simply drop, while the device is being written. The peer will never
        // be sent its token, so it must not remain a valid credential nobody holds.
        if (s.rejected || !s.isOpen()) {
          await this.tokens.revoke(issued.device.verifier);
          return;
        }
        s.state = "authenticated";
        s.verifier = issued.device.verifier;
        s.clientId = m.payload.clientId;
        s.clientName = m.payload.clientName;
        // The only place the token leaves the host, and the last it is held.
        s.send({ type: "pairAccepted", payload: { token: issued.token } });
        return;
      }
      case "listPanes":
        if (!this.requireAuthenticated(s)) return;
        s.send({ type: "paneList", payload: (await this.readLegacyState()).panes });
        return;
      case "listProjects":
        if (!this.requireAuthenticated(s)) return;
        s.send({ type: "projectList", payload: (await this.readLegacyState()).projects });
        return;
      case "ping":
        s.send({ type: "pong", payload: { token: m.payload.token } });
        return;
      case "subscribePane": {
        if (s.state !== "authenticated") {
          s.send({ type: "error", payload: { code: "not_authenticated", message: "pair first" } });
          return;
        }
        // Subscribing allocates a replay buffer keyed by pane id, so an
        // unchecked id both grows the hub without bound and seeds a value
        // that later reaches tmux as command text.
        if (!isTmuxPaneId(m.payload.paneId)) {
          s.send({ type: "error", payload: { code: "invalid_pane", message: "paneId must be a tmux pane id such as %3" } });
          return;
        }
        if (!await this.isLegacyPaneInScope(m.payload.paneId)) {
          sendUnpublishedPaneError(s);
          return;
        }
        // The scope check can wait on a workspace read. A session revoked or
        // closed meanwhile has already been torn down, so subscribing now
        // would pin a buffer and a subscriber nothing will ever release.
        if (!this.isSessionLive(s)) return;
        this.subscribePane(s, m.payload.paneId, m.payload.sinceSeq ?? null);
        return;
      }
      case "unsubscribePane": {
        this.unsubscribePane(s, m.payload.paneId);
        return;
      }
      case "sendInput": {
        if (s.state !== "authenticated") return;
        // Pane ids reach tmux control mode as command text, so a malformed one
        // is a protocol error to report, never something to forward.
        if (!isTmuxPaneId(m.payload.paneId)) {
          s.send({ type: "error", payload: { code: "invalid_pane", message: "paneId must be a tmux pane id such as %3" } });
          return;
        }
        // Buffer.from(..., 'base64') never throws — it drops characters
        // outside the alphabet — so malformed input would otherwise be typed
        // into the user's terminal as silently mangled bytes.
        const bytes = decodeBase64Payload(m.payload.data);
        if (!bytes) {
          s.send({ type: "error", payload: { code: "invalid_input", message: "data must be a base64 string" } });
          return;
        }
        // tmux pane ids are server-global: a well-formed id outside the
        // published workspace still names a real shell, so scope is checked
        // per frame rather than trusted from an earlier subscription.
        if (!await this.isLegacyPaneInScope(m.payload.paneId)) {
          sendUnpublishedPaneError(s);
          return;
        }
        // A device revoked while the scope check waited must not have its
        // keystrokes delivered after the fact.
        if (!this.isSessionLive(s)) return;
        await this.hub!.sendInput(m.payload.paneId, bytes);
        return;
      }
      case "listRituals": {
        if (s.state !== "authenticated") {
          s.send({ type: "error", payload: { code: "not_authenticated", message: "pair first" } });
          return;
        }
        const projectId = m.payload.projectId;
        const rituals = await this.listPublishedRituals(projectId);
        s.send({ type: "ritualList", payload: { projectId, rituals } });
        return;
      }
      case "launchRitual": {
        if (s.state !== "authenticated") {
          s.send({ type: "error", payload: { code: "not_authenticated", message: "pair first" } });
          return;
        }
        // The two refusals below are the bridge's own words, and a launcher
        // can throw `ClientVisibleError` to say something of its own. Anything
        // else a provider or the launcher throws is host text: the client is
        // told only that the launch failed, and the host log notes it.
        try {
          if (!await this.isPublishedRitual(m.payload.projectId, m.payload.ritualId)) {
            s.send({ type: "error", payload: CLIENT_ERRORS.ritualNotPublished });
            return;
          }
          if (s.state !== "authenticated") {
            s.send({ type: "error", payload: CLIENT_ERRORS.ritualSessionEnded });
            return;
          }
          const launcher = this.ritualLauncher ?? this.opts.launchRitual;
          await launcher(m.payload.projectId, m.payload.ritualId, m.payload.params);
        } catch (err) {
          if (err instanceof ClientVisibleError) {
            s.send({
              type: "error",
              payload: {
                code: CLIENT_ERRORS.ritualLaunchFailed.code,
                message: boundedClientMessage(err.message, CLIENT_ERRORS.ritualLaunchFailed.message),
              },
            });
            return;
          }
          s.send({ type: "error", payload: CLIENT_ERRORS.ritualLaunchFailed });
          this.logHostFailure("ritual launch", err);
          return;
        }
        try {
          await this.broadcastStateUpdates();
          this.notifyWorkspaceChanged();
        } catch (err) {
          s.send({ type: "error", payload: CLIENT_ERRORS.stateUpdateFailed });
          this.logHostFailure("state update after a ritual launch", err);
        }
        return;
      }
      case "control":
        await this.handleControl(s, m.payload);
        return;
      default:
        return;
    }
  }

  /**
   * Refuse a malformed or repeated hello with one fixed error, whichever
   * check it failed, so the answer reveals nothing and reflects nothing.
   *
   * Before authentication the peer is closed: it has broken the handshake
   * and is holding a pre-auth slot. An authenticated session is left exactly
   * as it was — the stray frame is refused, not the device.
   */
  private rejectHello(s: Session): void {
    if (s.state === "authenticated") {
      s.send({ type: "error", payload: PRE_AUTH_ERRORS.helloRejected });
      return;
    }
    s.reject(PRE_AUTH_ERRORS.helloRejected, CLOSE_POLICY_VIOLATION);
  }

  private requireAuthenticated(s: Session): boolean {
    if (s.state === "authenticated") return true;
    s.send({ type: "error", payload: { code: "not_authenticated", message: "pair first" } });
    return false;
  }

  private async broadcastStateUpdates(): Promise<void> {
    if (!this.listener) return;
    let legacy: { panes: PaneSnapshot[]; projects: Project[] } | undefined;
    for (const session of this.listener.activeSessions) {
      if (session.state === "authenticated") {
        legacy ??= await this.readLegacyState();
        session.send({ type: "projectList", payload: legacy.projects });
        session.send({ type: "paneListChanged", payload: legacy.panes });
      }
    }
  }

  private broadcastWorkspaceChanged(): Promise<void> {
    return this.enqueueWorkspaceOperation(async () => {
      if (!this.listener || !this.opts.workspaceProvider) return;

      const generation = this.workspaceGeneration;
      const workspace = await this.opts.workspaceProvider();
      this.rememberPublishedPanes(workspace, generation);
      if (workspace.revision === this.lastBroadcastWorkspaceRevision) return;

      this.workspaceSequence += 1;
      this.lastBroadcastWorkspaceRevision = workspace.revision;
      const message = {
        type: "workspaceChanged" as const,
        payload: {
          revision: workspace.revision,
          sequence: this.workspaceSequence,
          workspace,
        },
      };

      for (const session of this.listener.activeSessions) {
        if (
          session.state === "authenticated"
          && session.protocolVersion === PROTOCOL_VERSION
        ) {
          session.send(message);
        }
      }

      this.reclaimClosedPaneBuffers(workspace);
    });
  }

  /**
   * Release the output buffer of any pane the workspace no longer publishes.
   *
   * tmux pane ids are monotonic and never reused, and control mode has no
   * per-pane close event to hang this on, so without a sweep the hub retains a
   * buffer for every pane the session has ever opened. The workspace snapshot
   * is the authority on which panes still exist, and it is already computed
   * here for the broadcast.
   *
   * A pane a client is still streaming keeps its buffer even if the workspace
   * has dropped it: the subscription outlives the pane by design, and its
   * teardown path (onSessionClose / detachPaneStream) reclaims it instead.
   */
  private reclaimClosedPaneBuffers(workspace: ReadonlyWorkspaceSnapshot): void {
    if (!this.hub) return;
    for (const paneId of this.hub.bufferedPaneIds()) {
      if (hasPublishedTmuxBackedPane(workspace, paneId)) {
        this.closedPaneBufferCandidates.delete(paneId);
        continue;
      }
      this.closedPaneBufferCandidates.add(paneId);
      this.reclaimDetachedPaneBuffer(paneId);
    }
  }

  private reclaimDetachedPaneBuffer(paneId: string): void {
    if (!this.hub || !this.closedPaneBufferCandidates.has(paneId)) return;
    if (this.isPaneStreamed(paneId)) return;
    this.hub.forgetPane(paneId);
    this.paneSubscribers.delete(paneId);
    this.closedPaneBufferCandidates.delete(paneId);
  }

  /** True while any session holds a subscription or terminal stream on a pane. */
  private isPaneStreamed(paneId: string): boolean {
    if ((this.paneSubscribers.get(paneId)?.size ?? 0) > 0) return true;
    if (!this.listener) return false;
    for (const session of this.listener.activeSessions) {
      for (const stream of session.controlStreams.values()) {
        if (stream.paneId === paneId) return true;
      }
    }
    return false;
  }

  private async drainWorkspaceBroadcastNotifications(): Promise<void> {
    try {
      do {
        this.workspaceBroadcastPending = false;
        try {
          await this.broadcastWorkspaceChanged();
        } catch (error) {
          // A paired device can set this off with any change it makes, and
          // the provider's message and stack can hold private paths.
          this.logHostFailure("workspace change broadcast", error);
        }
      } while (this.workspaceBroadcastPending);
    } finally {
      this.workspaceBroadcastInFlight = false;
      if (this.workspaceBroadcastPending) {
        this.notifyWorkspaceChanged();
      }
    }
  }

  private readWorkspaceSnapshot(): Promise<{
    workspace: ReadonlyWorkspaceSnapshot;
    sequence: number;
  }> {
    return this.enqueueWorkspaceOperation(async () => {
      const provider = this.opts.workspaceProvider;
      if (!provider) {
        throw new Error("workspace provider is not available");
      }
      const generation = this.workspaceGeneration;
      const workspace = await provider();
      this.rememberPublishedPanes(workspace, generation);
      return { workspace, sequence: this.workspaceSequence };
    });
  }

  private enqueueWorkspaceOperation<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.workspaceOperationQueue.then(operation);
    this.workspaceOperationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readLegacyState(): Promise<{ panes: PaneSnapshot[]; projects: Project[] }> {
    return {
      panes: this.opts.paneProvider(),
      projects: this.opts.projectProvider(),
    };
  }

  private rememberPublishedPanes(workspace: ReadonlyWorkspaceSnapshot, generation: number): void {
    this.legacyPaneScope = {
      paneIds: publishedTmuxBackedPaneIds(workspace),
      generation,
      readAt: Date.now(),
    };
  }

  /**
   * True while the session is still authenticated, registered, and its socket
   * is OPEN. Registration alone is not enough: a socket in its closing
   * handshake stays in activeSessions until 'close' fires.
   */
  private isSessionLive(s: Session): boolean {
    return s.state === "authenticated"
      && s.isOpen()
      && (this.listener?.activeSessions.has(s) ?? false);
  }

  private async handleControl(
    s: Session,
    request: MobileControlRequest | { type: string; requestId?: unknown },
  ): Promise<void> {
    if (s.state !== "authenticated") {
      this.sendControl(s, this.controlError(
        this.safeRequestId(request),
        "not_authenticated",
        "pair first",
      ));
      return;
    }

    if (s.protocolVersion !== PROTOCOL_VERSION) {
      this.sendControl(s, this.controlError(
        this.safeRequestId(request),
        "protocol_mismatch",
        "control requires negotiated protocol v3",
      ));
      return;
    }

    if (!this.mobileGateway) {
      this.sendControl(s, this.controlError(
        this.safeRequestId(request),
        "control_unavailable",
        "workspace control is not available",
      ));
      return;
    }

    // Attach metadata has to reach the client before any output frame, or the
    // client cannot tell which stream the bytes belong to. Frames raised while
    // the request is in flight queue here; once the response is on the wire
    // this same callback forwards directly, so a live chunk can never overtake
    // the replay that preceded it.
    const queuedBinaryFrames: Array<{ streamId: string; sequence: number; payload: Uint8Array }> = [];
    let responseFlushed = false;
    const sendBinary = (streamId: string, sequence: number, payload: Uint8Array) => {
      if (responseFlushed) {
        s.sendBinary(streamId, sequence, payload);
        return;
      }
      queuedBinaryFrames.push({ streamId, sequence, payload });
    };

    try {
      const response = await this.mobileGateway.handle(request, {
        deviceScope: deviceScopeFor(s.verifier),
        ownerId: this.ownerIdForSession(s),
        connectionId: s.connectionId,
        sendBinary,
      });
      this.sendControl(s, response);
    } catch (error) {
      this.sendControl(s, this.controlErrorPayload(request, error));
      if (!(error instanceof MobileControlGatewayError) && !(error instanceof ClientVisibleError)) {
        this.logHostFailure("control request", error);
      }
    }

    // Drain before flipping the flag. Both steps are synchronous, so no frame
    // can arrive mid-drain and jump ahead of what is already queued.
    for (const frame of queuedBinaryFrames) {
      s.sendBinary(frame.streamId, frame.sequence, frame.payload);
    }
    queuedBinaryFrames.length = 0;
    responseFlushed = true;
  }

  private sendControl(s: Session, payload: MobileControlResponse): void {
    s.send({ type: "control", payload });
  }

  private controlErrorPayload(
    request: { requestId?: unknown },
    error: unknown,
  ): Extract<MobileControlResponse, { type: "error" }> {
    const requestId = this.controlErrorRequestId(request, error);
    const message = this.controlErrorMessage(error);
    const code = this.controlErrorCode(error);

    return this.controlError(requestId, code, message);
  }

  private controlError(
    requestId: string | undefined,
    code: string,
    message: string,
  ): Extract<MobileControlResponse, { type: "error" }> {
    return requestId
      ? { type: "error", requestId, code, message }
      : { type: "error", code, message };
  }

  private controlErrorCode(error: unknown): string {
    if (error instanceof MobileControlGatewayError) return error.code;
    return "internal_error";
  }

  /**
   * A gateway error is worded by the gateway, but can name a command or a
   * field the client sent, so it is cut to a bounded single line. So is a
   * `ClientVisibleError`, which host code throws to say something of its own.
   * Anything else was thrown by a provider or an executor: the client is told
   * only that the request failed.
   */
  private controlErrorMessage(error: unknown): string {
    if (error instanceof MobileControlGatewayError || error instanceof ClientVisibleError) {
      return boundedClientMessage(error.message, CONTROL_INTERNAL_ERROR_MESSAGE);
    }
    return CONTROL_INTERNAL_ERROR_MESSAGE;
  }

  private controlErrorRequestId(
    request: { requestId?: unknown },
    error: unknown,
  ): string | undefined {
    if (error instanceof MobileControlGatewayError && error.requestId) {
      return error.requestId;
    }
    return this.safeRequestId(request);
  }

  private safeRequestId(request: { requestId?: unknown }): string | undefined {
    return typeof request.requestId === "string" && request.requestId.trim().length > 0
      ? request.requestId
      : undefined;
  }

  /**
   * Only an authenticated, still-live session owns streams. Looking a
   * connection up by id rather than trusting the caller keeps one client from
   * detaching or typing into another's stream.
   */
  /**
   * The TUI owns pane creation and lifecycle; the daemon only forwards. Until
   * it registers, a mutation is unsupported rather than a crash.
   */
  setMobilePaneExecutors(executors: MobilePaneExecutors | null): void {
    this.mobilePaneExecutors = executors ?? undefined;
  }

  private requireMobileExecutors(): MobilePaneExecutors {
    if (!this.mobilePaneExecutors) {
      throw new MobileControlGatewayError(
        "command_not_supported",
        "this host cannot create or change panes yet",
      );
    }
    return this.mobilePaneExecutors;
  }

  private requireActionExecutor(): MobileActionExecutor {
    if (!this.mobileActionExecutor) {
      throw new MobileControlGatewayError(
        "command_not_supported",
        "this host does not support remote actions yet",
      );
    }
    return this.mobileActionExecutor;
  }

  private sessionForConnection(connectionId: string): Session {
    for (const s of this.listener?.activeSessions ?? []) {
      if (s.connectionId === connectionId && s.state === "authenticated") return s;
    }
    throw new MobileControlGatewayError("no_connection", "connection is not authenticated");
  }

  private controlStream(connectionId: string, streamId: string) {
    const session = this.sessionForConnection(connectionId);
    const stream = session.controlStreams.get(streamId);
    if (!stream) {
      throw new MobileControlGatewayError("no_stream", "unknown terminal stream");
    }
    return { session, stream };
  }

  private async attachPaneStream(
    context: MobileControlGatewayContext,
    paneId: string,
    sinceSeq?: number,
  ): Promise<MobileAttachedStream> {
    // A pane id reaches tmux as command text, and attaching allocates a replay
    // buffer keyed by it, so an unchecked id both grows the hub without bound
    // and seeds a value that later runs as a command.
    if (!isTmuxPaneId(paneId)) {
      throw new MobileControlGatewayError("invalid_pane", "paneId must be a tmux pane id such as %3");
    }
    if (!await this.isPublishedPane(paneId)) {
      throw new MobileControlGatewayError("unknown_pane", "pane is not published by this host");
    }
    this.closedPaneBufferCandidates.delete(paneId);

    const session = this.sessionForConnection(context.connectionId);
    // The client caps itself at two live terminals, but the host must not
    // depend on it doing so: each stream holds a subscription on a pane
    // buffer, so an unbounded client could pin arbitrary output forever.
    if (session.controlStreams.size >= MAX_CONTROL_STREAMS_PER_CONNECTION) {
      throw new MobileControlGatewayError(
        "too_many_streams",
        `a connection may hold at most ${MAX_CONTROL_STREAMS_PER_CONNECTION} terminal streams`,
      );
    }
    const streamId = randomUUID().slice(0, 8);
    const buffer = this.hub!.bufferFor(paneId);

    // Subscribe before reading the replay window so a chunk written during the
    // handoff is held rather than lost, then released once the replay it would
    // have duplicated has been sent.
    let replaySent = false;
    const pendingLive: Array<{ data: Buffer; seq: number }> = [];
    let latestSentSeq = 0;
    const teardown = buffer.subscribe((chunk) => {
      if (!replaySent) {
        pendingLive.push(chunk);
        return;
      }
      if (chunk.seq <= latestSentSeq) return;
      latestSentSeq = chunk.seq;
      context.sendBinary(streamId, chunk.seq, chunk.data);
    });
    session.controlStreams.set(streamId, { paneId, teardown });

    const snapshot = buffer.snapshot(sinceSeq);
    if (snapshot.data.length > 0) {
      context.sendBinary(streamId, snapshot.latestSeq, snapshot.data);
    }
    latestSentSeq = snapshot.latestSeq;
    replaySent = true;
    for (const chunk of pendingLive) {
      if (chunk.seq <= latestSentSeq) continue;
      latestSentSeq = chunk.seq;
      context.sendBinary(streamId, chunk.seq, chunk.data);
    }

    return {
      streamId,
      latestSeq: snapshot.latestSeq,
      hasReplay: snapshot.data.length > 0,
      // Anything the client cannot append onto what it already holds has to be
      // replaced outright, or it would splice unrelated output together.
      replayMode:
        sinceSeq === undefined || snapshot.gap || sinceSeq > snapshot.latestSeq
          ? "replace"
          : "append",
    };
  }

  private async detachPaneStream(connectionId: string, streamId: string): Promise<void> {
    const { session, stream } = this.controlStream(connectionId, streamId);
    stream.teardown();
    session.controlStreams.delete(streamId);
    this.reclaimDetachedPaneBuffer(stream.paneId);
  }

  private async sendPaneStreamInput(
    connectionId: string,
    streamId: string,
    data: Buffer,
  ): Promise<void> {
    const { stream } = this.controlStream(connectionId, streamId);
    await this.hub!.sendInput(stream.paneId, data);
  }

  private async resizePaneStream(
    connectionId: string,
    streamId: string,
    cols: number,
    rows: number,
  ): Promise<void> {
    const { stream } = this.controlStream(connectionId, streamId);
    this.hub!.resizePane(stream.paneId, cols, rows);
  }

  /** Streams are scoped to real tmux-backed panes the workspace publishes. */
  private async isPublishedPane(paneId: string): Promise<boolean> {
    const { workspace } = await this.readWorkspaceSnapshot();
    return hasPublishedTmuxBackedPane(workspace, paneId);
  }

  /**
   * The v2 `subscribePane` / `sendInput` scope. It applies the same
   * published-pane predicate as v3 terminal streams (from a fresh read or the
   * scope cached by the most recent one), falling back to the
   * legacy pane list (what v2 `listPanes` publishes) only when no workspace
   * snapshot is wired. Any failure to read scope fails closed; the cause is
   * logged on the host and never sent to the client.
   */
  private async isLegacyPaneInScope(paneId: string): Promise<boolean> {
    try {
      if (!this.opts.workspaceProvider) {
        return this.opts.paneProvider().some((pane) => pane.id === paneId);
      }
      // Input arrives per keystroke and a snapshot read is expensive, so a
      // scope that no notification has invalidated and that is younger than
      // the TTL answers directly, in both directions. Anything else re-reads.
      const cached = this.legacyPaneScope;
      if (
        cached
        && cached.generation === this.workspaceGeneration
        && Date.now() - cached.readAt <= LEGACY_PANE_SCOPE_TTL_MS
      ) {
        return cached.paneIds.has(paneId);
      }
      // A provider captures its panes before awaiting slower reads, so a
      // notification during the read means the answer may already be stale.
      // Re-read once; if the workspace changes again during that read, refuse
      // rather than authorize from a snapshot known to be out of date.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const generation = this.workspaceGeneration;
        const published = await this.isPublishedPane(paneId);
        if (generation === this.workspaceGeneration) return published;
      }
      return false;
    } catch (error) {
      // The provider's message and stack can carry private paths, so only a
      // bounded classification of the failure is logged.
      LogService.getInstance().error(
        `bridge v2 pane scope check failed (${classifyScopeError(error)}); refusing the request`,
        "BridgeDaemon",
      );
      return false;
    }
  }

  private async isPublishedRitual(projectId: string, ritualId: string): Promise<boolean> {
    if (this.opts.workspaceProvider) {
      const { workspace } = await this.readWorkspaceSnapshot();
      return hasPublishedRitual(workspace, projectId, ritualId);
    }
    return this.opts.ritualProvider(projectId).some((ritual) => ritual.id === ritualId);
  }

  private async listPublishedRituals(projectId: string | null): Promise<Ritual[]> {
    if (!this.opts.workspaceProvider) {
      return this.opts.ritualProvider(projectId);
    }
    const { workspace } = await this.readWorkspaceSnapshot();
    const project = projectId === null
      ? workspace.projects[0]
      : workspace.projects.find((candidate) => candidate.id === projectId);
    if (!project || project.rituals.state === "stale") return [];
    return project.rituals.rituals.map((ritual) => ({
      id: ritual.id,
      displayName: ritual.displayName,
      description: ritual.description ?? null,
      scope: ritual.scope,
      projectId: ritual.scope === "project" ? project.id : null,
    }));
  }

  /**
   * A dropped socket must not leave a live tmux subscription behind writing
   * into a session nobody is reading.
   */
  private onSessionClose(s: Session): void {
    this.mobileGateway?.clearOwner(this.ownerIdForSession(s));
    const paneIds = new Set([
      ...[...s.controlStreams.values()].map((stream) => stream.paneId),
      ...s.subscribedPaneIds,
    ]);
    for (const stream of s.controlStreams.values()) stream.teardown();
    s.controlStreams.clear();
    for (const teardown of s.subscriptionTeardowns.values()) teardown();
    s.subscriptionTeardowns.clear();
    for (const paneId of [...this.paneSubscribers.keys()]) {
      this.dropPaneSubscriber(paneId, s);
    }
    for (const paneId of paneIds) this.reclaimDetachedPaneBuffer(paneId);
  }

  private ownerIdForSession(s: Session): string {
    // connectionId is server-generated and cannot be spoofed by hello. It is
    // deliberately stricter than clientId ownership: a second socket using
    // the same device token cannot resume or clear the first socket's action.
    return s.connectionId;
  }

  private subscribePane(s: Session, paneId: string, sinceSeq: number | null) {
    const buffer = this.hub!.bufferFor(paneId);
    this.unsubscribePane(s, paneId, false);

    let subs = this.paneSubscribers.get(paneId);
    if (!subs) { subs = new Set(); this.paneSubscribers.set(paneId, subs); }
    subs.add(s);
    s.subscribedPaneIds.add(paneId);

    const off = buffer.subscribe((chunk) => {
      s.send({
        type: "paneOutput",
        payload: {
          paneId,
          data: chunk.data.toString("base64"),
          seq: chunk.seq,
        },
      });
    });
    s.subscriptionTeardowns.set(paneId, off);

    // Subscribe before replay so data written during handoff is not lost.
    const snap = buffer.snapshot(sinceSeq ?? undefined);
    if (snap.data.length > 0) {
      s.send({
        type: "paneOutput",
        payload: {
          paneId,
          data: snap.data.toString("base64"),
          seq: snap.latestSeq,
        },
      });
    }
  }

  private unsubscribePane(s: Session, paneId: string, reclaim = true) {
    s.subscriptionTeardowns.get(paneId)?.();
    s.subscriptionTeardowns.delete(paneId);
    this.dropPaneSubscriber(paneId, s);
    s.subscribedPaneIds.delete(paneId);
    if (reclaim) this.reclaimDetachedPaneBuffer(paneId);
  }

  /** Drops a subscriber, and the pane's entry once it holds no subscribers. */
  private dropPaneSubscriber(paneId: string, s: Session): void {
    const subs = this.paneSubscribers.get(paneId);
    if (!subs) return;
    subs.delete(s);
    if (subs.size === 0) this.paneSubscribers.delete(paneId);
  }
}
