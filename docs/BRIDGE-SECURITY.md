# Bridge and daemon security model

Psyche Build has two WebSocket transports and a separate canonical local
control IPC surface. Pane input can reach shells, so network reachability,
authentication, project scoping, and operation authorization must be evaluated
separately. A local socket or a successful handshake does not itself authorize
protected operations.

This document states what each surface trusts and refuses. It describes the
implementation's boundaries and known gaps, not blanket security certification.
Read it before adding a message type to any of these protocols.

## The three surfaces

| | LAN bridge | Legacy loopback daemon | Canonical control IPC |
|---|---|---|---|
| Code | `src/services/bridge/` | `src/daemon/` | `src/control/server.ts` |
| Transport | TLS WebSocket on `0.0.0.0`, ephemeral port | Plaintext WebSocket on `127.0.0.1:47123` by default | Unix socket or Windows named pipe |
| Discovery | Bonjour `_psyche._tcp` | none | canonical project-root endpoint |
| Auth | device token from bounded pairing, which a build with rule 13 keeps on the host as a verifier only once it has migrated the device file, or invite profile only where wired | 256-bit token in `~/.config/psyche/token`, replaced with `psyche daemon --rotate-token` | project-scoped control credentials and authenticated task bindings |
| Clients | companion apps | legacy local tooling | `psyche mcp` and control clients |
| Availability boundary | published workspace and negotiated protocol | each daemon instance enforces its project root | production operator commands and provider registration refuse pending trusted native brokers |

The LAN bridge is reachable from other machines and runs inside the TUI, so a
bridge crash can take down that session. Loopback and IPC reduce network
exposure, but do not isolate the application from arbitrary same-user code.

## What is trusted

The host operating-system user, intended credential store, tmux session and git
executable are part of the trusted computing base. Repository contents, paths,
configuration values and every client frame remain untrusted input, including
frames from authenticated clients. The wire decoder checks the envelope;
per-field validation and authorization belong at the consuming boundary.

Authentication is not authorization. Each legacy daemon instance limits pane
operations to its configured project root, but its token is a **per-user, operator-equivalent** credential, not a distinct project credential. Possession
of the same token can authenticate to other daemon instances using that token.
Project lookup checks do not create protection against arbitrary same-user
processes that can read the credential or start another daemon.

The separate [Agent surface control](./AGENT-SURFACE-CONTROL.md) contract uses
canonical project roots and authenticated task subjects. Agent credentials
cannot self-grant, widen, renew, approve, or register browser providers.
In production, `operatorCommandPolicy` defaults to `disabled`: operator
`command.submit` returns `operator_authority_unavailable`, and
`provider.register` returns `provider_authority_unavailable`. The
`trusted-test-only` policy is not a production workaround. Native user-presence
and identity brokers remain prerequisites for these operations; a token or
visible approval drawer does not supply them.

Provider-only connections, exact capability leases and child-WebView automation
have implementation/test contracts, but those are not proof of a functioning
production grant/approval/provider-registration path. Native lifecycle and
automation commands continue to reject callers other than the trusted main
WebView. The broader support-claim reconciliation is tracked separately in #504;
this security-document correction does not enable authority or qualify a release.

## First-pair trust

The companion's initial self-signed certificate fingerprint is learned from
Bonjour discovery: this is **trust on first use (TOFU)**, not independently
authenticated host identity. Later certificate pinning protects continuity with
the chosen pin; the pairing code does not cryptographically bind the discovered
host identity or certificate to an independently trusted one. A malicious first
pairing/discovery path therefore remains a separate risk from guessing a code.
Pair only through a trusted local network and independently check the intended
host; do not describe the six-digit code as protection against every first-pair
impersonation. The #280 invite protocol slice is not evidence that production
pairing and revocation have been integrated or accepted.

## Rules

### 1. A pane id is command text. Validate its shape, do not just quote it

The pane transports drive tmux through control mode (`tmux -C attach-session`), which
is **line-oriented**: one command per line on the subprocess's stdin. Quoting an
argument protects the *argument* boundary. Only rejecting control characters
protects the *command* boundary — a newline inside single quotes still ends the
line, and everything after it is parsed as a new tmux command. tmux ships
`run-shell`, so that is arbitrary code execution as the user.

`src/utils/tmuxTarget.ts` is the single guard for this:

- `assertTmuxPaneId` — a pane id must match `%<digits>`, the exact format
  `#{pane_id}` produces and the only format psyche ever stores.
- `quoteTmuxArgument` — rejects `\x00-\x1f` and `\x7f` before quoting, so any
  other interpolated value (a session name derived from a directory name, say)
  cannot break the line either.
- `assertSingleTmuxCommandLine` — a final check on the assembled command, so a
  future call site that skips the guards above still cannot cross the boundary.

Anything reaching `TmuxControl` goes through all three. That class lives in
`src/services/tmuxControl.ts` and is shared by both transports — it was
duplicated per transport until the copies drifted. Note that
`bridge.ts` reaches tmux a different way — `execFileSync` with an argument
array — which is not affected by any of this; do not "helpfully" convert those
call sites to shell strings.

### 2. Pane operations stay inside the daemon's project

The loopback daemon is scoped to a single project root. Every pane request
resolves through `resolveConfiguredPaneId`, which looks the id up in that
project's `.psyche/psyche.config.json` and fails with `pane_not_found`
otherwise. That covers `panes.capture`, `panes.status`, `panes.attach`,
`panes.focus`, `panes.kill` and `panes.meta`.

`panes.input` and `panes.resize` address a pane indirectly, by `streamId` from
a prior `panes.attach` — so they inherit the check that attach already did.
**A new handler that takes a pane id directly must call
`Connection.resolveScopedPaneId`.** Skipping it lets a client authorized for
one project read output from, and type into, any tmux pane on the machine.

### 3. Guessing a secret must be bounded

The LAN pairing code is six digits — 10^6 values — inside a five-minute window,
on a listener that advertises itself over Bonjour. Unbounded guessing is a
feasible attack from any device on the network, and a successful pair issues a
durable device token with pane-input rights.

`PairingFlow` therefore closes the window after `PAIR_MAX_ATTEMPTS` (5) wrong
codes, with close reason `exhausted`; the client sees `pairRejected` with reason
`too_many_attempts`, and the host must consciously run `:pair` again. Pairing-code
comparison uses `timingSafeEqual` behind a length guard. The legacy loopback
daemon token also uses a guarded timing-safe comparison.

The LAN `TokenStore` finds a device by hashing the presented token to its
verifier (rule 13) and comparing that with each stored verifier with
`timingSafeEqual`, in `validate`. `touch` and `revoke` are given a verifier
and compare it the same way. Both sides are always 32 bytes, so the length of
what a peer presents changes only the time to hash its own input, never the
comparison, and every record is compared with no early exit. This says less than "constant-time lookup", which is not claimed:

- the time taken grows with the number of paired devices, and includes reading
  and parsing `devices.json` on each call;
- after the lookup, the daemon's own handling of a match and of a miss takes
  different paths and different time. That difference is whether a 256-bit
  token is valid, which the answer states anyway.

`PairingFlow.attempt` returns the outcome — `accepted`, `invalid_code`,
`too_many_attempts`, `expired`, `no_window_open` — and the daemon forwards it
verbatim. **Do not reconstruct the reason from `isOpen()` before and after.**
An exhausted window and an already-expired one both end closed, so that
inference tells a user who merely idled that someone is guessing at their code.
`consume()` remains as a boolean view of `attempt()`.

Any future short-secret challenge needs an explicit attempt budget. A random
256-bit daemon token has a different guessing risk from a six-digit code, but
its entropy does not bound connection/resource exhaustion. Do not generalize a
timing-safe primitive at one call site to a whole transport or token store (the
device store's digest comparison above is not a constant-time lookup either).

### 4. Decoded payloads must be validated, not just typed

`Buffer.from(str, 'base64')` never throws: it skips characters outside the
alphabet and tolerates wrong padding. `Buffer.from('!!!!', 'base64')` is an
empty buffer and `Buffer.from('zz z', 'base64')` is two arbitrary bytes — both
silently, which makes a `try`/`catch` around the decode dead code.

These payloads carry *keystrokes*. Silently mangling a byte sequence and typing
the remains into a terminal is worse than refusing it: a truncated multi-byte
sequence can leave stray control characters in the user's shell, and the client
never learns its frame was malformed. Use `decodeBase64Payload` from
`src/utils/base64.ts`, which validates canonical RFC 4648 base64 first and
returns `null` rather than a mangled buffer.

### 5. A single frame must never be able to stop the server

Three distinct crash routes, all of which were reachable:

- **Unhandled `'error'` events.** `ws` emits `'error'` on abrupt peer resets,
  and Node's `EventEmitter` *rethrows* an `'error'` with no listener. Every
  socket, every `WebSocketServer`, and the `https.Server` after `listen`
  needs a listener. On the LAN bridge these route to
  `WSSListenerEvents.onServerError`.
- **Unhandled promise rejections.** The daemon's message handler is `async`.
  An escaping rejection terminates the process on modern Node, so the
  `'message'` listener catches and replies `internal_error` instead.
- **Handler throws on malformed input.** A missing or non-string field must
  produce an error frame, not an exception. `panes.attach` with no `id` used to
  be a one-frame denial of service.

### 6. Resources a client controls are bounded

- The LAN bridge `maxPayload` is 1 MiB
  (`MAX_CLIENT_FRAME_BYTES = 1024 * 1024`; `ws` defaults to 100 MB, which an
  unauthenticated peer can send repeatedly to exhaust the heap).
- The legacy loopback daemon closes a connection that has not authenticated
  within `AUTH_DEADLINE_MS` (10 s). This is not a LAN bridge guarantee.
- The canonical control socket closes a connection that has not authenticated
  within `CONTROL_PRE_AUTH_DEADLINE_MS` (10 s), with `auth_timeout`. It does
  not cap how many such connections are open at once.
- The LAN `WSSListener` holds a connection that has not authenticated to the
  limits under [LAN bridge pre-authentication limits](#lan-bridge-pre-authentication-limits)
  below. They bound how many such connections exist and how long each lives.
  They do not bound everything one of them can cost while it lives; do not
  describe them as complete pre-authentication denial-of-service protection.
- Canonical control IPC bounds each frame to 4 MiB and queued input to 128 frames / 8 MiB.
  These limits belong to `src/control/server.ts`, not to the LAN WebSocket.
- A connection may hold at most `MAX_STREAMS_PER_CONNECTION` (64) attached
  streams.
- A connection registers **one** `output` listener on the shared `TmuxControl`
  emitter and fans out internally, rather than one per attached stream.
- A v3 mobile bridge connection may hold at most
  `MAX_CONTROL_STREAMS_PER_CONNECTION` (4) terminal streams.
- Each LAN bridge pane output ring is bounded to 256 KiB
  (`PaneOutputBuffer` default capacity). The iOS terminal registry attaches at
  most two visible panes and retains at most 64 KiB of output per pane.
- Mobile control requests time out on the client after 15 seconds
  (`ControlRequestClient.defaultTimeout`). A timeout is not proof the host did
  not act.
- Mobile pane-spawn idempotency remembers 128 keys for each paired device, for
  at most 64 devices (rule 10). Pending remote action sessions are capped at
  64 and expire after five minutes.
- Mobile file preview reads are capped at 200,000 bytes and browser/diff git
  output is capped at 16 MiB.
- The encoded workspace-cache file is capped at 256 KiB total, across its
  host-keyed records. Draft count is capped at 24 per cached state, and each
  draft is capped at 4,096 characters.
- Invite authentication, where used, is profile `bridge.v3` only: 10-minute
  lifetime, 32-byte secret, 16-byte invite ID, five wrong presentations,
  16 retained records, 2,048-byte payload cap, and 60-second clock-skew
  tolerance.

#### LAN bridge pre-authentication limits

`PreAuthGate` (`src/services/bridge/PreAuthGate.ts`) tracks every TCP
connection the LAN listener accepts, from accept until its socket closes. A
connection counts against these limits until it authenticates with a device
token or a pairing code:

| Limit | Value | Constant |
|---|---|---|
| Unauthenticated connections, all addresses | 32 | `PRE_AUTH_MAX_CONNECTIONS` |
| Unauthenticated connections, one remote address | 4 | `PRE_AUTH_MAX_CONNECTIONS_PER_ADDRESS` |
| Time to finish TLS and the WebSocket upgrade | 10 s | `PRE_AUTH_UPGRADE_DEADLINE_MS` |
| Time to authenticate, counted from accept | 5 min (`PAIR_WINDOW_MS`) | `PRE_AUTH_DEADLINE_MS` |
| Size of one frame before authentication | 4 KiB | `PRE_AUTH_MAX_FRAME_BYTES` |
| Time to finish closing after a rejection | 2 s | `PRE_AUTH_CLOSE_GRACE_MS` |
| Length of a `hello` field; of its token | 256; 512 characters | `HELLO_MAX_FIELD_CHARS`, `HELLO_MAX_TOKEN_CHARS` |

- A connection over either cap is destroyed before the TLS handshake. It is
  told nothing. A slot is free again as soon as the connection that held it
  authenticates or closes.
- Authenticated sessions are not counted and are not touched when a cap or
  deadline acts on another connection. The 1 MiB `maxPayload` still applies to
  them.
- A second `hello` on one connection, or a `hello` whose fields are missing,
  mistyped or over length, is refused. An authenticated session that repeats
  its `hello` gets the error and keeps its session.
- A refused peer is sent one of four fixed errors in the existing `error`
  message, then a close with code 1008 or 1009: `auth_timeout`,
  `frame_too_large`, `invalid_hello`, `parse_failed`. Nothing the peer sent and
  nothing about the host is included.
- Cap refusals and transport errors from unauthenticated peers are logged on
  the 1st, 2nd, 4th, 8th… occurrence, without the peer's address.
- The bridge refuses to start with a limit that is zero, negative, fractional
  or inconsistent with another, rather than start unbounded.
- The v2 and v3 wire messages and the pairing attempt budget are unchanged.

What these limits do not do:

- Eight source addresses can hold all 32 slots for the length of the
  authentication deadline and keep a new device from pairing. Paired devices
  that are already connected are unaffected.
- The authentication deadline runs from accept, not from the opening of a
  pairing window, so a connection opened before `:pair` is run has less than
  the full window left.
- The frame bound is applied when a complete message is handled, not at the
  transport, and there is no limit on how many frames an unauthenticated
  connection sends before its deadline.
- `stop()` drops unauthenticated connections at once, but a silent
  authenticated peer can still hold it for the WebSocket library's 30-second
  close timeout.

### 7. Destructive git operations are not remotely reachable

`killBridgePane` deliberately leaves the worktree and branch on disk and
returns them, so a remote client cannot destroy uncommitted work as a side
effect of closing a pane. Deletion stays an explicit act in the TUI. Keep it
that way.

### 8. A peer is told what the bridge wrote, never what the host threw

This rule covers the LAN bridge. Two things were sent that should not have
been.

**The project name went to peers that had not authenticated.** `welcome`
carries `projectName`. The bridge sends `welcome` on connect, and again in
answer to a v3 `hello` ahead of the token lookup. `sendWelcome` now fills the
field for an authenticated session only, so both of those carry `null`. The
protocol has always allowed `null` there, and the iOS client does not read the
field. One welcome still carries the name: the v3 welcome to a device that
paired first and sent its `hello` afterwards on the same connection. A paired
device otherwise gets project names from `projectList`, the pane lists and the
workspace snapshot, which all require authentication. The host name in
`welcome` is unchanged: it is already in the Bonjour advert.

**Error text from the host went to clients.** An exception from a provider, an
executor, the device store or a launcher can carry an absolute path or a
tool's output, and the bridge forwarded it as the error `message`. The decoder's
own message quoted the frame it could not read. Clients now get these:

| Failure | Code | Message |
|---|---|---|
| Frame is not a JSON message with a string `type` and an object `payload` | `parse_failed` | `frame could not be parsed` |
| A v2 handler threw | `parse_failed` | `request could not be handled` |
| Ritual is not published by the host | `ritual_failed` | `ritual is not published by this host project` |
| Session is no longer authenticated when the launcher is about to run | `ritual_failed` | `session is no longer authenticated` |
| The launcher, or the read of published rituals, threw | `ritual_failed` | `ritual could not be launched` |
| State could not be re-read after a launch | `state_update_failed` | `state update failed` |
| A v3 control request failed outside the gateway's own checks | `internal_error` | `control request failed` |

The codes are the ones the bridge already used; only the messages changed.
What a peer is sent before authentication is unchanged apart from the welcome:
the fixed refusals under
[LAN bridge pre-authentication limits](#lan-bridge-pre-authentication-limits),
`invalid_token`, `not_authenticated`, `pairRejected` and the `closing` notice,
all worded by the bridge; `pairChallenge` while a pairing window is open; and
`pong`, which returns the token the peer put in its own `ping`.

Two kinds of error keep their own message, because it was written for the
client. Each is cut to one line of at most 160 characters
(`CLIENT_ERROR_MESSAGE_MAX_CHARS`), with control characters replaced by
spaces:

- A `MobileControlGatewayError`, which the gateway words. It can name a command
  or a field the client sent. Inspection and action-session refusals reach the
  client this way only when they are a `MobileInspectionError` or a
  `RemoteActionSessionError`, whose wording is fixed where they are raised; an
  error that merely carries one of their codes is treated as a host failure.
- A `ClientVisibleError`, which a ritual launcher can throw to say something
  of its own. Its message is always a literal where it is thrown. Two places
  throw one: the launcher used before the cockpit is ready ("psyche UI not
  ready — try again in a moment"), and the cockpit's launcher when a ritual
  stopped being published between the check and the launch. It is honoured
  on the ritual launch path only. Thrown from any other handler it is treated
  as a host failure.

**A new error path sends a constant from `CLIENT_ERRORS`
(`src/services/bridge/clientErrors.ts`), a `MobileControlGatewayError` or a
`ClientVisibleError`. It never sends `String(err)` or
`err.message` of an error whose wording it does not own.**

**The host log gets the class of the failure, not its text.** A failure the
host raised is noted under source `bridge` as a fixed label, the error's class
name and its errno name if it has one, for example
`bridge request failed (Error, ENOENT)`. The message and the stack are not
logged: they can hold private paths and tool output, and the log can be copied
out of the cockpit. A failed workspace broadcast is noted the same way. A
malformed frame and a refusal the bridge worded itself are not host failures
and are not logged.

Each kind of failure is written on its 1st, 2nd, 4th, 8th… occurrence, so a
client that keeps sending while the host is degraded does not fill the
1,000-entry log through this path. A kind is also written whenever its last
entry is a minute old, so a later failure is not lost behind an old count. At
most 64 kinds are counted apart; further kinds are counted and named together.

What this rule does not cover:

- **Text inside successful answers is not filtered.** An `actions.result`
  carries a message written by the action that ran, and several actions build
  it from a caught error, so it can contain exception text and paths. That is a
  remaining gap of the same kind, tracked in #506.
- A handler failure on a v2 message is still reported as `parse_failed`, which
  misnames it. Changing the code is a wire change and was left alone.
- A handler failure before authentication, such as an unreadable device store
  during `hello`, is answered with the fixed pre-authentication error. The host
  log notes it under the label `request before authentication`, on the same
  1st, 2nd, 4th, 8th… schedule, since a peer that has not authenticated can
  cause it at will.
- Because the log holds no message, it says that something failed and of what
  kind, not why. The component that failed is where the cause is reported.
- The bound on a kept message replaces control characters only. Zero-width and
  direction-override characters in a command or field name the client sent are
  echoed back to that client.
- A transport error on the listener is still logged with the message `ws` or
  Node gave it, at warning level and one entry each time. Those messages are
  worded by the library, not by a provider.
- The class name and the errno name are checked for their shape, not against a
  list. An error whose author put other text of that shape in `name` or `code`
  would have it logged.
- The loopback daemon and the canonical control socket have their own error
  paths and are not changed by this rule.

### 9. A missing file is the only empty state

The LAN bridge keeps three files in `~/.psyche/bridge`: `cert.pem` and
`key.pem`, the self-signed certificate every paired device pins, and
`devices.json`, the devices it accepts. Two reads used to fail open:

- `loadOrCreateTLS` created a new certificate after *any* read error, not only
  a missing file. One spell of denied access changed the fingerprint, and every
  paired device then saw a different host.
- `TokenStore` read a device file it could not parse as an empty list. The next
  pairing wrote that list back and every paired device was revoked without
  anyone having asked.

Now a file that is absent is the only thing read as "nothing stored yet".
Everything else is a `BridgeStateError`, and nothing is regenerated, replaced
or rewritten:

| State on disk | What happens |
|---|---|
| Neither `cert.pem` nor `key.pem` | A new pair is created, once |
| One of the two without the other | `Incomplete bridge TLS material`; the bridge does not start |
| Both, but not a matching certificate and key | `Invalid bridge TLS material`; the bridge does not start |
| Either cannot be read | `Could not read bridge TLS material`, with the errno name; the bridge does not start |
| Either is not a regular file | `Could not read bridge TLS material (not a regular file)`; the bridge does not start |
| No `devices.json` | No devices are paired |
| `devices.json` is not version 1 or 2 with a list of complete device records (rule 13 says what a complete record is) | `Invalid bridge device store` |
| `devices.json` cannot be read | `Could not read bridge device store`, with the errno name |
| `devices.json` is not a regular file | `Could not read bridge device store (not a regular file)` |
| A write of `devices.json` fails | `Could not write bridge device store`, with the errno name; the previous file is kept |

A symbolic link in place of any of the three files counts as "not a regular
file", as does a directory or a FIFO. Before this rule all three files were
read through a link, and the device store replaced the link on its next
write. A link is now refused, including one that points at a valid file: an
install that kept any of the three as a link must replace it with the file.

The daemon reads the device list before it creates or opens anything, so a bad
list stops the bridge at start instead of surfacing at the first pairing. Once
the list and the certificate have been read, and before it listens, it
rewrites a list that still holds tokens (rule 13). If
the list goes bad while the bridge is running, each `hello`, pairing and
revocation fails and the file is left as it is; when the file is restored the
running bridge accepts its devices again. `:pair` opens no pairing window
while the list cannot be read, or on a bridge that is not listening: the code
could not be used, and a device that tried would take the code and then fail
to be stored. The device list is no longer cached
in memory, for two reasons: a write that failed used to leave the cache
changed, so a device could be revoked in memory and paired again after a
restart; and a revocation made by a second cockpit on the same files was not
seen by the first.

These messages are written for the host's user and hold no path, so they are
written to the host log in full, which is the exception to rule 8's "the
message and the stack are not logged". `:devices` and `:pair` show them in the
status line. A failure at start is written to the log only: nothing on screen
says the bridge did not start until one of those two commands is used. They
are not sent to a client: a peer gets the fixed errors of rule 8.

**To recover.** The bridge will not choose for you. It starts once, when the
cockpit starts: after repairing a file that stopped it, restart the cockpit.

- *Device list:* restore `~/.psyche/bridge/devices.json` from a backup, or move
  it aside. With no file, no device is paired and each must pair again. A
  backup made by a build from before rule 13 holds tokens; they are back on
  disk from the restore until the bridge next starts and migrates the file.
- *Certificate:* restore the missing or damaged file. If that is not possible,
  delete both `cert.pem` and `key.pem`. The next start creates a new identity,
  and every paired device must be removed and paired again, because the
  fingerprint it pinned no longer matches. The old entries in the device list
  stay valid devices until they are revoked with `:devices`: deleting the
  certificate does not clear them.

Other properties of these files:

- `~/.psyche/bridge` is tightened to mode `0700` at start if it has group or
  other access; the bridge does not start if that fails. Not checked on
  Windows.
- The pair is created by writing each file under a temporary name and
  hard-linking it into place. A link fails if the name is taken, so an existing
  file is never replaced and a reader never sees half a file. If the key cannot
  be put in place, the certificate just placed is removed again.
- Two cockpits started together on a machine with no identity end up with the
  same pair: the one that loses the race reads the winner's files.
- The fingerprint is computed as before, SHA-256 over the certificate's DER
  bytes, so devices paired with an earlier build keep working.

What this rule does not cover:

- A crash between placing the certificate and placing the key leaves a
  certificate alone, which the next start reports as incomplete. Recovery is
  the manual step above.
- A crash during creation can leave a `*.tmp` file in the directory. It is
  mode `0600` inside a `0700` directory, and can be deleted.
- Creating the pair needs a file system with hard links. On one without them
  the bridge reports `Could not create bridge TLS material` and does not
  start.
- Two cockpits changing the device list at the same moment can still lose one
  change: each reads, changes and writes without a lock between processes.
- A session that is already authenticated is not checked against the list
  again. Each cockpit runs its own listener, and revoking closes sessions on
  the listener of the cockpit that revoked. A device revoked from one cockpit
  keeps a session it has open on another until that session ends; it cannot
  open a new one.
- A missing `devices.json` is an empty list, so a directory that is briefly
  missing (an unmounted home, a restore in progress) reads as no devices. A
  phone that connects then is told `invalid_token`, and the iOS client deletes
  its credential on that answer.
- The file is checked with `lstat` and then read by name. A link put there
  between the two is followed. Only the owner can do that once the directory
  is `0700`.
- If `~/.psyche/bridge` is itself a link, the directory it points at is the
  one tightened to `0700`. The mode is not read back afterwards, and the owner
  and mode of the files inside are not checked.
- The new directory entries are not flushed to disk after they are linked. A
  power loss just after creation can lose one or both, which the next start
  reports as incomplete or creates again.
- On a network file system a link can report that the name is taken although
  it succeeded. The bridge then waits for a key that is not coming and
  reports the pair as incomplete.
- With three cockpits starting at once, one of which fails to place its key,
  another can read a certificate and key from two different creators and
  report a valid pair as invalid. It fails closed, and a restart reads the
  pair correctly.
- While the device list cannot be read, a peer that keeps sending `hello` can
  add a line to the host log about once a minute, on top of the doubling
  schedule of rule 8.
- There is no command in the cockpit to reset the bridge identity or the device
  list. Recovery is by hand.
- The legacy loopback daemon's token had the same fault and is covered by
  rule 11.
- Only the shape of the device list is checked. Its contents are not signed,
  so anything that can write the file can add a device.

### 10. A spawn key belongs to the device that sent it

A `panes.spawn` request carries an `idempotencyKey` chosen by the client, so
that a retry after a lost reply returns the first pane instead of opening a
second. The gateway kept those keys in one map for the whole host. A second
paired device that sent a key the first had used:

- with the same launch, was answered with the first device's pane, worktree
  path and branch, and nothing was spawned for it;
- with a different launch, was refused with `idempotency_conflict`, which told
  it the key was in use;
- by spawning 128 times, pushed the first device's keys out of the map, so the
  first device's retry opened a second pane.

The shipped cockpit does not yet give the bridge a pane executor, so a paired
device's `panes.spawn` is answered `command_not_supported` and none of the
above was reachable from a real device. This rule hardens the gateway for when
spawning is wired; its tests use a test executor.

Keys are now remembered per device. `BridgeDaemon` gives the gateway a
`deviceScope` with every control request: a SHA-256 digest, under a fixed
prefix, of the verifier the device file holds for the device (rule 13). It is
the same on every connection the device makes, which a retry after a
reconnect needs; the client cannot choose it, as it can its `clientId`; and
the gateway holds neither the token nor the verifier. Each device has its own
128 keys. The gateway remembers keys for 64 devices, up to 8,192 keys in all,
and drops those of the device that least recently sent a spawn request (a
replay or a refused conflict counts as a request). Revoking a device through the cockpit
drops its keys. A spawn request with no device scope is refused: there is no
shared fallback. A key and its launch are remembered as SHA-256 digests, so they
take the same space however long they were. The remembered outcome holds the
pane's title and branch as the executor returned them.

For one device nothing changes: the same key and launch replays the first
outcome on any of its connections, the same key with a different launch is an
`idempotency_conflict`, and a failed spawn can be retried under the same key.

What this rule does not cover:

- Keys are held in memory. After the cockpit restarts, a retry of a spawn that
  succeeded before the restart opens a second pane.
- A device is its token, which the host knows by its verifier. A device that
  pairs again is a new device to this rule, and two installations that hold a
  copy of one token are one device.
- Within one device, a 129th key pushes out the oldest even if that spawn is
  still running.
- With more than 64 paired devices spawning, the one that least recently sent
  a spawn request loses its remembered keys, even if it has been busy in other
  ways. A spawn that fails holds its device's place while it runs, so it can
  push out another device's keys even though it is not remembered afterwards.
- A remembered key does not expire. A key used again much later replays the
  first answer, whose pane may have been closed since.
- A spawn already past its checks when the device is revoked still opens its
  pane, and its key is then remembered, as the most recent entry, until the
  device's entry is pushed out. Until then it holds one of the 64 places and
  can push out another device's keys. `panes.spawn` does not check again that the session is live after it
  has read the workspace, as pane input does. Tracked in #506.
- Only revoking through the cockpit drops a device's keys. Removing a device
  by editing `devices.json` does not.
- Only `panes.spawn` has an idempotency key. Killing a pane, changing its
  title and launching a ritual are not deduplicated.
- The canonical control socket keeps its own idempotency records, scoped as
  [Control Plane](CONTROL-PLANE.md) describes. This rule does not touch them.

### 11. The local listeners before authentication

The loopback daemon and the canonical control socket can be reached only from
this machine. Four things about them before anyone has authenticated were
looser than they needed to be.

**The loopback WebSocket took upgrade requests from browsers.** Its
`verifyClient` returned `true` for everything. The token still decided who was
authenticated, but a web page open in the user's browser could reach the
listener, hold connections and try tokens. `verifyLoopbackClient`
(`src/daemon/loopbackOrigin.ts`) now answers 403 to any upgrade request that
carries an `Origin` header, whatever its value: a browser always sends one, and
the local tools this daemon is for do not. There is no list of allowed
origins. A client that is a web page, or that sets `Origin` itself, can no
longer connect; none in this repository does. A page can therefore no longer
open a WebSocket, hold one open or try tokens.

**The loopback token was replaced after any read failure.** `readOrCreateToken`
created a new token when the file could not be read, and when it was shorter
than a token. Every client holding the old token was locked out. Now a file
that is not there is the only thing read as "no token yet":

| State of `~/.config/psyche/token` | What happens |
|---|---|
| Absent | A token is created, once, by an exclusive hard link |
| Cannot be read | `Could not read the daemon token`, with the errno name; the daemon does not start |
| Empty, blank or shorter than 32 characters | `Invalid daemon token`; the daemon does not start and the file is left as it is |
| A symbolic link that points at nothing | `Could not read the daemon token: the token file is a symbolic link that points at nothing`; nothing is written through the link |
| Not a regular file: a FIFO, a socket, or a link to a device | `Could not read the daemon token: the token file is not a regular file`; the daemon does not start, nothing is read, and it is left as it is. A directory gives the errno message above |
| Larger than 4,096 bytes | `Invalid daemon token: the token file is larger than a daemon token can be`; the daemon does not start, at most 4,097 bytes are read, and the file is left as it is |
| Cannot be created | `Could not create the daemon token`, with the errno name |

To recover from an invalid token file, restore it, delete it, or run
`psyche daemon --rotate-token` (rule 12). Deleting it creates a new token at
the next start, and every client must read the file again. Two daemons that start together with no token end up with the same one.

The token is the first thing the daemon reads, and the control socket's
directory is checked when its server starts. `psyche mcp` starts the daemon
detached, with its output discarded, so either failure reaches the caller
only as `control_owner_unavailable`. Run the daemon by hand to see the
message, as [Agent surface control](./AGENT-SURFACE-CONTROL.md) describes.

**The control socket was restricted after it was already listening, and a
failure to restrict it was ignored.** A Unix socket is created with whatever
the umask leaves, and `chmod 0600` came after `listen`, with errors swallowed.
The directory's mode was applied only when the directory was created. Now:

- before the socket exists, `secureControlEndpointParent` checks the directory
  it will be in: a real directory, not a link, owned by this user. The
  product's own directory, `~/.psyche/runtime/sockets`, is tightened to `0700`.
  Any other directory is refused if group or others can write to it, and is
  never changed;
- if the socket cannot be set to `0600` the server closes it, removes it and
  does not start.

With the directory at `0700`, no other user can reach the socket in the moment
before it is restricted.

**A peer could hold a control-socket connection without ever authenticating.**
One that has not completed `hello` within `CONTROL_PRE_AUTH_DEADLINE_MS`
(10 s) is now sent `auth_timeout` and closed, as on the loopback WebSocket.
The option that sets the deadline can only shorten it.

What this rule does not cover:

- **Code running as the same user.** It can read the token and the control
  credentials, leave out `Origin`, and connect to the socket. None of this
  rule is a defence against it.
- Replacing the loopback token, and what happens to connections opened with
  the old one, is rule 12.
- The token file's own mode is not repaired if it was loosened after it was
  created, and the token is read through a symbolic link if one is there.
- A web page can still tell that something is listening on the port. A plain
  HTTP request from a page is answered with `426 Upgrade Required` by the HTTP
  server under the WebSocket, and the page can hold such a connection for as
  long as that server keeps it alive.
- Only the socket's own directory is examined: not the directories above it,
  and not access control lists.
- A directory the caller chose is accepted when others can read and enter it
  (mode `0755`). With a permissive umask the socket is then reachable by
  other users between `listen` and `chmod`. The product's own directory is
  `0700`, and it is the only one the daemon uses.
- The timeout's message says the `hello` was not received, also when it was
  received and its verification outlasted the deadline. The connection stays
  unauthenticated either way.
- Neither listener caps the number of unauthenticated connections. Each is
  bounded in time only.
- The control socket still removes whatever is at its path before it binds,
  and still sends the text of an unexpected error to an authenticated or
  unauthenticated local peer in its `internal` and `bad_request` errors.
- Directory checks are skipped on Windows, where the endpoint is a named pipe.
  The pipe keeps Windows' default access list; it is not narrowed to this
  user.
- A crash while the token is being created can leave a `*.tmp` file beside it.
- Creating the token needs a file system with hard links. On one without them
  the daemon reports `Could not create the daemon token` and does not start.

### 12. A replaced token stops working, for open connections too

The loopback daemon read its token once, when it started, and checked a
connection once, when it authenticated. A token that had leaked stayed valid
for as long as the file existed, and a connection opened with it stayed valid
for as long as the daemon ran. The only way to replace the token was to delete
the file and restart every daemon. The owner approved the design for this rule
on #506.

**`psyche daemon --rotate-token` replaces the token.** It writes a new 256-bit
token under a temporary name, flushes it and renames it over
`~/.config/psyche/token`. From the rename, a daemon of this build authenticates
nobody with the old token: there is no period in which both work for a new
connection. This holds on a local file system; a network file system that
caches file attributes can serve the old file's details, and with them the old
token, until its cache expires. The file's format does not change, so an older build reads a
rotated token like any other. `rotateToken` is in `src/daemon/token.ts`.

**The command prints the new token `ROTATE_SETTLE_MS` (6 s) later, not at
once.** It may be run in a pane that a holder of the old token is watching,
and what a terminal shows is sent to that pane's watchers. Six seconds is one
sweep (below) and a margin, by which time a running daemon has closed them.
While it waits the command says so on its error output, with no token in what
it says. No flag shortens the wait.

| State of the token file | `--rotate-token` |
|---|---|
| Valid | Replaced |
| Absent | Created, with its directory |
| Empty, blank, shorter than 32 characters or larger than 4096 bytes | Replaced. Starting the daemon leaves such a file alone until the user acts, and running this command is the user acting |
| Cannot be read | `Could not rotate the daemon token`, with the errno name; the file is left as it is |
| Cannot be replaced (the write or the rename fails) | The same message; the old token stays valid, and the temporary file is removed before the command returns |
| A symbolic link, whatever it points at | `Could not rotate the daemon token: the token file is a symbolic link`; nothing is written through the link and the link is not replaced |
| A directory, or anything else that is not a file | `Could not rotate the daemon token: what is under the token file's name is not a file`; left as it is |

When a rotation fails, nothing is printed.

**A running daemon holds no copy of the token.** `DaemonTokenFile` reads the
file whenever its identity (device, inode, size and change times) is not the
one last seen, and whenever it was last read within two seconds of its last
change, because some file systems keep times only to the second. Otherwise it
answers from a digest it kept. A connection is
authenticated against what the file holds at that moment, in `hello` or in a
`Bearer` header, and remembers the digest of the token it used.
`serveLoopbackConnections` (`src/daemon/index.ts`) then compares that digest
with the file's:

- before every frame the connection sends is handled; and
- every `TOKEN_SWEEP_MS` (5 s), for every open connection, because pane output
  is pushed without a request.

A connection whose token is no longer the file's is sent `error` with code
`token_rotated` and closed with code 4401. From that moment it is sent
nothing: no pane output, and no reply to a request still being handled. What
it sends is not handled, a request of its that is still running submits no
further control command, and an attach that was still being looked up starts
no stream.

**While it serves, the daemon never creates a token.** If the file is missing,
unreadable, not a file, larger than 4096 bytes or shorter than a token, no
connection authenticates, and open ones are closed as above. A token is
created only when `psyche daemon` is run and there is none, to serve or with
`--print-token`, or by the rotate command.
So deleting the file closes every connection within 5 s and keeps clients out
until the file is restored, a daemon is started, or the token is rotated. When
the file is usable again the running daemon accepts it without a restart.

Revoking is rotating. There is one shared credential and no per-client
identity, so there is nothing narrower to revoke.

What this rule costs, and what it does not do:

- **A daemon started by an older build still holds the old token.** It read
  the token once, when it started, and it accepts the old token and refuses
  the new one until it is restarted. That includes the detached daemon
  `psyche mcp` starts. Restart every daemon that predates this rule when the
  token is rotated; until then the old token is not dead, and a watcher of one
  of that daemon's panes can still be shown the new token.
- After a rotation every client of the loopback WebSocket, in every project of
  this user, is disconnected within 5 s and must read the file again and
  reconnect. Nothing reconnects for it.
- Until a connection is closed for this, it is sent what it would have been
  sent: up to 5 s of pane output, workspace changes, and the reply to a
  request that finishes in that time. A request it sends in that time is
  refused at once.
- A control command that was already submitted when the token was replaced
  still takes effect. No further one is submitted for that request.
- A peer that does not answer the close keeps its TCP connection for up to
  30 s more, which is the WebSocket library's close timeout. Nothing is sent
  to it or handled from it in that time.
- The check is against the file as it is when the check runs. A `hello` that
  is checked just before a rotation lands is accepted, and that connection is
  closed at its next frame or the next sweep.
- The wait before the token is printed assumes a daemon that is running and
  responsive. One that is stalled for longer than the wait has not swept yet.
- Two rotations at once leave one whole token, the later one. The other
  command prints a token that no longer works; `--print-token` shows the
  current one.
- Rotation is not scheduled and does not happen on its own. A person runs the
  command.
- The token is not per project and not per client. That would change where
  and how the credential is stored.
- It is no defence against code running as the same user, which reads the new
  file as easily as the old one. And it does not undo what the old token's
  holder already did: a client could type into panes, which is a shell as the
  user, and leave something running there. Treat a leaked loopback token as a
  compromised account, not only a credential to replace.
- The canonical control socket's credentials and the LAN bridge's device
  tokens are not touched by this command.
- A symbolic link swapped in between the command's check and its rename is
  replaced by the new file. Nothing is written through it.
- The directory is flushed after the rename where the platform allows it. If
  that flush fails, a power loss in the next moments can bring the old token
  back.
- A command that is killed while it rotates can leave a `*.tmp` file beside
  the token, as creating one can.
- A daemon that cannot use the file says so once on its error output, and
  again each time the file goes from usable to unusable. A client that tries
  to authenticate is told only `unauthorized`. An open connection is told
  `token_rotated`, in the same words, also when the file was deleted or made
  unreadable and not replaced.
- The daemon checks the file synchronously, so that frames from one connection
  stay in order: at least one `stat` per frame and per sweep, and an open and
  a read when the file has changed or has only just changed. If the home
  directory is on a file system that stalls, the daemon stalls with it,
  control socket included.
- The two-second rule covers a file system that keeps times to the second.
  One that keeps them more coarsely, or a clock set back between two writes,
  can still hide a rewrite of the same size made in place. `--rotate-token`
  replaces the file, which changes its inode, so it does not depend on this.
- A failed `psyche daemon --rotate-token` or `--print-token` ends with the
  message and Node's stack trace on the error output of the terminal it was
  run in. The message names no path; the trace names where the product is
  installed.

### 13. The device file holds a verifier, never the token

`devices.json` used to hold each paired device's token as it was issued.
Anything that read the file once (a backup, a copied home directory, a
file-disclosure bug, a loosened mode) could connect as every paired device
until each was revoked. Rule 3's comparison did not change that: it hashed the
stored tokens on the way to comparing them.

**Once migrated, the file holds a verifier for each device and no token.** The verifier
is `SHA-256("psyche-bridge-device-verifier\0" || token)` in lower-case
hexadecimal, with the token taken as UTF-16 code units, little-endian. A plain hash is
enough: a token is 256 random bits, so there is nothing to guess, and a slow
or salted function would buy nothing. `deviceVerifier` is in
`src/services/bridge/TokenStore.ts`. The file is
`{ "version": 2, "devices": [{ "verifier", "clientId", "clientName", "pairedAt", "lastSeenAt" }] }`.

- **A presented token is hashed, then compared.** `validate` computes the
  verifier of what the peer presented and compares it with every stored one.
  A verifier read from the file and presented as a token is hashed like
  anything else and matches nothing.
- **The verifier is the device's name on the host.** `listDevices` returns
  it, `:devices` passes it to `revokeDevice`, and a session remembers it so
  that revoking can find the session. A token given to `revokeDevice` revokes
  nothing. The verifier is not shown in the cockpit.
- **The host keeps a token only while it handles the frame that carries it:**
  a `hello`, or at pairing from issuing the token until `pairAccepted` is
  sent. No session, log line or file written by this build keeps it after
  that. This is about what the bridge holds on to, not about what a memory
  dump shows; and while a file still holds tokens, because its migration
  could not be written, every read of it loads them.
- **Nothing changes on the wire.** A device is still sent a token at pairing
  and presents it in `hello`. The iOS client and `protocol-fixtures` are as
  they were.

**A file an earlier build wrote is migrated.** `BridgeDaemon.start` calls
`TokenStore.migrate` once the device list and the TLS identity have been read
and before it listens. A bridge that those two stop has migrated nothing:

| What the file holds at start | What happens |
|---|---|
| Records with `verifier` only | Nothing is written |
| One or more records with `token` and no `verifier` | Each is replaced by the same record with the token's verifier. The whole list is written once, by a synced temporary file and a rename, as version 2. No copy of the old file is kept |
| A record with both, or with neither; a `verifier` that is not 64 lower-case hexadecimal digits; a version other than 1 or 2 | `Invalid bridge device store`; the bridge does not start and nothing is migrated in part |
| The migration cannot be written | The old file is left as it was and the bridge starts. Every device still authenticates, against a verifier computed each time the file is read. The log says `Could not write bridge device store`, with the errno name, and that the list still holds tokens. The next write of any kind migrates |

While a migration is waiting to be written:

- A device that connects is let in, and is sent no error for the
  `lastSeenAt` write that fails with it. The failure goes to the host log on
  the schedule of rule 8. When no migration is waiting, a failed `lastSeenAt`
  write is answered with the fixed `parse_failed` error as before, and the
  iOS client ends the connection on that.
- `:pair` tries the migration again and opens no pairing window if it still
  cannot be written, with the same message in the status line: the code would
  be spent and the device not stored.
- `:devices` shows the message in the status line, for about two seconds,
  after its list is dismissed or when the list is empty. A revocation reports
  its own outcome instead.

A record is read by its own shape, not by the file's version, because of the
second case under "Going back" below. Migration happens at start and inside
every later write of the list: a pairing, a revocation, and the `lastSeenAt`
update that every authenticated `hello` makes. A plain read (`:devices`, a
`hello` that is refused) writes nothing. Whatever else a record held is not
carried into the new file: a record is its five fields.

**Going back to an earlier build is one-way.** A verifier cannot be turned
back into a token.

- *A build that has rule 9 and not this rule* (`v0.0.4` to `v0.0.6`) reads version 2 as
  `Invalid bridge device store`. The bridge does not start, and the file is
  left as it is. Installing the newer build again restores every device.
  Moving the file aside starts with no devices, and each must pair again.
- *A build from before rule 9* (`v0.0.3` and earlier) does not check the
  version. It finds no token in any record and answers every device
  `invalid_token`, on which the iOS client deletes its credential: that
  device must pair again even if the newer build is installed again later.
  A device that pairs on such a build is appended to the file with its token,
  and the newer build migrates that one record at its next write or start.
  Its `:devices` lists the migrated devices and cannot revoke them.

**Quit every cockpit of an earlier build before starting this one.** A
cockpit that is already running does not see the migration the way a freshly
started one does:

- *With rule 9 and not this rule,* it reads the file on every `hello`, and
  from the migration on it refuses the file and lets no device in.
- *From before rule 9,* it keeps the list in memory and writes all of it back
  whenever a device connects to it. That puts every token back on disk as
  issued, marks the file version 1 again, and drops any device paired through
  the newer build since. The newer build reports nothing: it migrates the
  file again at its next write, and the dropped device must pair again.

These were observed by running the device store of `v0.0.2`, of `main` before
rule 9 (as `v0.0.3` ships it) and of the rule 9 build against a migrated file,
and again with the `v0.0.6` source against a file this build migrated.
No test here runs an earlier build's code.

What this rule costs, and what it does not do:

- A token that was copied out of the file before the migration still works
  afterwards, and so does one in a backup of the old file. The migration
  cannot know. If the file may have been read by anyone else, revoke the
  devices with `:devices` and pair them again.
- An earlier build can have left tokens outside `devices.json`, and the
  migration does not look for them: a `devices.json.tmp` or
  `.devices.json.*.tmp` beside it after a crash or a failed write, and, from
  a cockpit that was killed while `:devices` was open, a
  `/tmp/psyche-choicePopup-*.json`. With no cockpit running, they can be
  deleted. Temporary files this build writes hold verifiers.
- The old file is replaced, not overwritten in place. Its blocks stay on the
  disk until the file system reuses them.
- While a migration cannot be written, the tokens stay in the file. Nothing
  on screen says so until `:devices` or `:pair` is used; the log has it from
  the start.
- The migration at start reads the list, then writes it. A pairing or a
  revocation that another cockpit makes between the two is undone, as with
  any two writes of the list at one moment (rule 9).
- It is no defence against code running as the same user, which can add a
  verifier of its own to the file, or read a token from the bridge's memory
  while a `hello` is being handled.
- Device tokens are still not rotated and do not expire. A device's token is
  valid until the device is revoked.
- It does not protect the token on the device, or in transit beyond what TLS
  and the pinned fingerprint do.
- Two records with one token, which only a file written by hand has, have one
  verifier: the first is the one found, and revoking removes both, as before.
- Spawn keys remembered for a device (rule 10) are forgotten at the upgrade,
  because the scope they are filed under changes. They are held in memory and
  are lost at every restart already.
- Two cockpits of this build that migrate together write the same list.
- The loopback daemon's token (rules 11 and 12) and the control socket's
  credentials are not touched by this rule.

## Config integrity

`.psyche/psyche.config.json` is the pane registry — the only record mapping a
pane to its worktree and branch. Losing it loses the map back to the user's
in-progress work, so it gets treated as data, not as a cache:

- **Reads distinguish "absent" from "unreadable".** Only `ENOENT` yields an
  empty project. A read or parse failure raises `config_unreadable` /
  `config_corrupt` rather than falling back to `{ panes: [] }` — that fallback,
  followed by a write, silently erased every pane record.
- **Writes are atomic** (`atomicWriteJson`, write-then-rename). A truncating
  write leaves a torn registry if the process dies mid-write.
- **Every read-modify-write goes through `mutateBridgeConfig`**, which
  serializes them. Concurrent lanes otherwise read the same snapshot and the
  last write wins, dropping panes. `mutateBridgeConfig` also skips the write
  entirely if the mutation throws.

Adding a new config mutation means using `mutateBridgeConfig`. Doing the
read-parse-write inline is the bug, every time.

## Mobile protocol boundary

The LAN bridge supports wire protocol versions 2 and 3. Version 2 is the legacy
pane/project/ritual message set. Version 3 keeps those messages and adds the
top-level `control` and `workspaceChanged` envelopes. A client must negotiate a
supported version in `hello`; `control` requests on non-v3 sessions fail with
`protocol_mismatch`.

The v3 gateway is a bridge adapter, not durable OpenCoven protocol ownership.
It validates every target against the host-published workspace snapshot:
terminal streams require a tmux-backed published pane; pane creation requires a
published project root or worktree; inspection requires an available worktree
for the pane and rejects absolute or escaping paths; action replies must belong
to an owner-scoped pending action session. Unsupported, missing, or unwired
executors return correlated errors such as `command_not_supported` rather than
fixture-shaped success.

The legacy v2 `subscribePane` and `sendInput` messages apply the same
published-pane check on every frame, because tmux pane ids are server-global
and a well-formed id outside the workspace still names a real shell. Without a
workspace snapshot the scope is the legacy pane list that `listPanes` returns.
An unpublished pane, or a scope that cannot be read, is refused with the v3
`unknown_pane` error and nothing reaches tmux. So that each keystroke does not
rebuild the snapshot, the published pane set from the latest workspace read is
reused until a workspace-change notification arrives or
`LEGACY_PANE_SCOPE_TTL_MS` passes. A notification that lands during a scope
read forces one re-read, and a second one refuses the request. A session that
is revoked, closed, or in its closing handshake when the check returns is
dropped before anything is subscribed or typed. Scope-read failures are logged
as an error class name only, never the provider's message or stack.

Ritual metadata publication is wired and bounded, but production mobile ritual
execution is still a gap until #242 completes. Fixture roots, `DemoStore`,
`-uiFixture`, and fixture-only debug controls are test scaffolding and must not
be used as evidence for production bridge behavior.

## Tests

The rules above are pinned by:

| Test | Covers |
|---|---|
| `__tests__/utils/tmuxTarget.test.ts` | the shared pane-id and quoting guard |
| `__tests__/utils/base64.test.ts` | strict base64 validation of wire payloads |
| `__tests__/services/tmuxControl.test.ts` | no tmux command is built from an injecting pane id |
| `__tests__/bridge/PairingFlow.test.ts` | the pairing attempt budget |
| `__tests__/bridge/PreAuthGate.test.ts` | pre-authentication admission policy: both caps, both deadlines, limit validation, `hello` shape |
| `__tests__/bridge/bridgePreAuthLimits.test.ts` | the same limits over a real TLS WebSocket with test-controlled timers: deadline expiry, cap exhaustion and recovery, frame bound, `hello` rejection, unchanged wire fixtures and pairing budget |
| `__tests__/bridge/bridgeDaemonHardening.test.ts` | pairing, input validation, v2 pane scope (races, cache), socket errors, frame cap — over a real TLS WebSocket |
| `__tests__/bridge/legacyPaneScope.test.ts` | every pane v2 `listPanes` advertises passes the v2 pane scope |
| `__tests__/bridge/bridgeDisclosure.test.ts` | over a real TLS WebSocket: no frame before authentication names the project; a failed request is answered with a fixed message; the host log holds the failure's class only, written on the 1st, 2nd, 4th, 8th… occurrence |
| `__tests__/bridge/TLSCertificate.test.ts`, `__tests__/bridge/TokenStore.test.ts` | identity files: missing, incomplete, invalid, unreadable and linked files are refused and left as found; failed writes; two processes creating the pair together; the unchanged fingerprint |
| `__tests__/bridge/bridgeIdentityFailClosed.test.ts` | the same through the daemon over a real TLS WebSocket with the real device store: start, restart, a device list that goes bad while running, and its recovery |
| `__tests__/bridge/spawnKeyScope.test.ts`, `__tests__/bridge/mobileControlGateway.test.ts` | spawn keys: two paired devices sending one key each get their own pane, over a real TLS WebSocket; replay for one device across connections; concurrent spawns; the per-device and device-count bounds; revocation |
| `__tests__/controlSocketHardening.test.ts` | control socket over a real Unix socket: a silent or trickling peer is closed at the deadline and an authenticated one is not; the socket and its directory are owner-only; a socket that cannot be restricted is not served; a shared or linked directory is refused and left unchanged |
| `__tests__/daemon/loopbackPreAuth.test.ts` | loopback WebSocket over a real listener: any `Origin` is answered 403; the token file is created once, and an unreadable, short, oversized, uncreatable or non-regular one (a FIFO, a socket, a link to a device) is an error that changes nothing |
| `__tests__/daemon/loopbackTokenRotation.test.ts` | replacing the loopback token, with a real listener and a temporary token file: the old token is refused in `hello` and `Bearer`; an open connection is closed at its next request or at the sweep and is sent nothing more; a restart, two daemons on one file, a `hello` racing a rotation; a failed write or rename leaves the old token valid; a deleted or unreadable file closes connections and creates nothing; links and non-files are refused |
| `__tests__/bridge/deviceVerifierStore.test.ts` | the device file with the real store and, through the daemon, over a real TLS WebSocket: no issued token is in the file; a stored verifier presented as a token is refused; a file an earlier build wrote is migrated at start, in one write, with every device still working; a mixed file; a file of neither form is refused whole; a migration that cannot be written; concurrent migration and pairing; restart; revocation by verifier |
| `__tests__/bridge/TokenStore.compare.test.ts` | every stored verifier is compared through `timingSafeEqual` with no early exit, and the store has no ordinary comparison of a token or a verifier |
| `__tests__/bridge/clientErrors.test.ts` | the length bound applied to kept messages; the reviewed list of places where bridge code reads an error's message |
| `__tests__/daemon/daemonConnection.test.ts` | auth, project scoping, crash resistance, stream limits |
| `__tests__/daemon/bridgeConfigIntegrity.test.ts` | config reads, atomic writes, concurrent mutation |
| `__tests__/securityDocsContract.test.ts` | documentation claim guards; not runtime security or end-to-end acceptance |

## Reporting

Follow [SECURITY.md](../SECURITY.md) and submit a private vulnerability report at
<https://github.com/OpenCoven/psyche-build/security/advisories/new>.
Do not post vulnerabilities, tokens, private prompts, exploitable details or
sensitive logs in public issues, pull requests or discussions. If the private
form is unavailable, use the established private maintainer channel described
in SECURITY.md and verify the recipient before sharing sensitive material.
Ordinary non-sensitive support belongs in the channels named by SUPPORT.md.
