import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';

const security = readFileSync(new URL('../docs/BRIDGE-SECURITY.md', import.meta.url), 'utf8');

// Claim guards for #505. These verify the documentation, not the runtime's
// security properties. Production authority and transport tests remain separate.
describe('bridge security documentation truthfulness', () => {
  it('routes vulnerability reports privately rather than to public issues', () => {
    assert.match(security, /\[SECURITY\.md\]\(\.\.\/SECURITY\.md\)/);
    assert.match(security, /https:\/\/github\.com\/OpenCoven\/psyche-build\/security\/advisories\/new/);
    assert.doesNotMatch(security, /Security issues in this repository:.*\/issues/);
    assert.match(security, /Do not post vulnerabilities/);
  });
  it('distinguishes the canonical local control socket from both WebSockets', () => {
    assert.match(security, /Canonical control IPC/);
    assert.match(security, /src\/control\/server\.ts/);
    assert.match(security, /Unix socket or Windows named pipe/);
  });
  it('does not treat a per-user legacy token as project-isolated credentials', () => {
    assert.match(security, /per-user, operator-equivalent/);
    assert.match(security, /same token can authenticate to other daemon instances/);
    assert.match(security, /Authentication is not authorization/);
  });
  it('reports production operator and provider refusals instead of implying live grants', () => {
    assert.match(security, /operator_authority_unavailable/);
    assert.match(security, /provider_authority_unavailable/);
    assert.match(security, /trusted-test-only.*not a production workaround/);
  });
  it('limits the timing-safe claim to implementations that actually use it', () => {
    // This pinned a stated gap: the device store compared tokens with `===`.
    // #506 item 4 closed it, so the statement it pins is now what the store does.
    assert.match(security, /The LAN `TokenStore` finds a device by hashing the presented token to its\s+verifier/);
    assert.match(security, /`touch` and `revoke` are given a verifier\s+and compare it the same way/);
    assert.doesNotMatch(security, /Code and\ntoken comparisons use `timingSafeEqual`/);
  });
  it('distinguishes first-pair TOFU from authenticated identity binding', () => {
    assert.match(security, /trust on first use \(TOFU\)/);
    assert.match(security, /pairing code does not cryptographically bind/);
    assert.match(security, /Bonjour/);
  });
  it('does not mistake frame limits for unauthenticated connection bounds', () => {
    // #556 gave the LAN listener a deadline and connection caps of its own.
    // They are stated as limits with their constants, apart from the frame
    // limits, and still not as complete protection.
    assert.match(security, /\| Unauthenticated connections, all addresses \| 32 \| `PRE_AUTH_MAX_CONNECTIONS` \|/);
    assert.match(security, /\| Unauthenticated connections, one remote address \| 4 \| `PRE_AUTH_MAX_CONNECTIONS_PER_ADDRESS` \|/);
    assert.match(security, /\| Time to authenticate, counted from accept \| 5 min \(`PAIR_WINDOW_MS`\) \| `PRE_AUTH_DEADLINE_MS` \|/);
    assert.match(security, /do not\s+describe them as complete pre-authentication denial-of-service protection/);
    assert.match(security, /They do not bound everything one of them can cost/);
    assert.doesNotMatch(security, /no application-level idle authentication deadline/);
    assert.doesNotMatch(security, /no pre-authentication connection cap/);
    assert.match(security, /4 MiB.*128 frames.*8 MiB/);
  });
  it('states what a LAN peer is told, and what that leaves uncovered', () => {
    // #506 items 2 and 3. The claims are bounded to what the code does: the
    // welcome's project name and the error messages, not every string sent.
    assert.match(security, /fills the\s+field for an authenticated session only/);
    assert.match(security, /One welcome still carries the name/);
    assert.match(security, /\| A v3 control request failed outside the gateway's own checks \| `internal_error` \| `control request failed` \|/);
    assert.match(security, /\| A v2 handler threw \| `parse_failed` \| `request could not be handled` \|/);
    assert.match(security, /`CLIENT_ERROR_MESSAGE_MAX_CHARS`/);
    assert.match(security, /It never sends `String\(err\)` or\s+`err\.message` of an error whose wording it does not own/);
    assert.match(security, /The host log gets the class of the failure, not its text/);
    assert.match(security, /A kind is also written whenever its last\s+entry is a minute old/);
    assert.match(security, /A transport error on the listener is still logged with the message `ws` or\s+Node gave it/);
    assert.match(security, /It is honoured\s+on the ritual launch path only/);
    assert.match(security, /Text inside successful answers is not filtered/);
    assert.match(security, /under the label `request before authentication`/);
    assert.match(security, /loopback daemon and the canonical control socket have their own error\s+paths/);
    assert.doesNotMatch(security, /no error text (ever )?reaches a client/i);
    assert.doesNotMatch(security, /caught text goes to the host log/);
  });
  it('states what the bridge does with identity files it cannot use, and how to recover', () => {
    // #506 items 6 and 7. The recovery steps are part of the claim: a bridge
    // that refuses to regenerate must say what the user is to do instead.
    assert.match(security, /A missing file is the only empty state/);
    assert.match(security, /\| One of the two without the other \| `Incomplete bridge TLS material`; the bridge does not start \|/);
    assert.match(security, /\| `devices\.json` is not version 1 or 2 with a list of complete device records \(rule 13 says what a complete record is\) \| `Invalid bridge device store` \|/);
    assert.match(security, /nothing is regenerated, replaced\s+or rewritten/);
    assert.match(security, /delete both `cert\.pem` and `key\.pem`/);
    assert.match(security, /every paired device must be removed and paired again/);
    assert.match(security, /without a lock between processes/);
    assert.match(security, /loopback daemon's token had the same fault and is covered by\s+rule 11/);
    assert.match(security, /Its contents are not signed/);
    assert.doesNotMatch(security, /device list is tamper-proof|cannot be modified/i);
  });
  it('states that a spawn key is scoped to a device, and what that does not give', () => {
    // #506 item 8.
    assert.match(security, /A spawn key belongs to the device that sent it/);
    assert.match(security, /Keys are now remembered per device/);
    assert.match(security, /a SHA-256 digest, under a fixed\s+prefix, of the verifier the device file holds for the device/);
    assert.match(security, /remembers 128 keys for each paired device, for\s+at most 64 devices/);
    assert.match(security, /Keys are held in memory\. After the cockpit restarts, a retry of a spawn that\s+succeeded before the restart opens a second pane/);
    assert.match(security, /Only `panes\.spawn` has an idempotency key/);
    assert.doesNotMatch(security, /exactly[- ]once/i);
  });
  it('states how device tokens are compared without claiming a constant-time lookup', () => {
    // #506 item 4.
    assert.match(security, /hashing the presented token to its\s+verifier \(rule 13\) and comparing that with each stored verifier with\s+`timingSafeEqual`/);
    assert.match(security, /"constant-time lookup", which is not claimed/);
    assert.doesNotMatch(security, /the tokens are still stored as they are issued/);
    assert.doesNotMatch(security, /ordinary JavaScript string equality to search device/);
  });
  it('states that the device file holds verifiers, how an old file is migrated, and that going back is one-way', () => {
    // #506 item 4, second half. The format is part of the claim: the document
    // and the store must name the same hash, prefix and version.
    assert.match(security, /### 13\. The device file holds a verifier, never the token/);
    assert.match(security, /`SHA-256\("psyche-bridge-device-verifier\\0" \|\| token\)` in lower-case\s+hexadecimal, with the token taken as UTF-16 code units, little-endian/);
    assert.match(security, /\{ "version": 2, "devices": \[\{ "verifier", "clientId", "clientName", "pairedAt", "lastSeenAt" \}\] \}/);
    assert.match(security, /A verifier read from the file and presented as a token is hashed like\s+anything else and matches nothing/);
    assert.match(security, /No copy of the old file is kept/);
    assert.match(security, /nothing is migrated in part/);
    assert.match(security, /The old file is left as it was and the bridge starts/);
    assert.match(security, /\*\*Going back to an earlier build is one-way\.\*\*/);
    assert.match(security, /on which the iOS client deletes its credential/);
    assert.match(security, /\*\*Quit every cockpit of an earlier build before starting this one\.\*\*/);
    assert.match(security, /puts every token back on disk as\s+issued/);
    assert.match(security, /No test here runs an\s+earlier build's code/);
    assert.match(security, /once the device list and the TLS identity have been read\s+and before it listens/);
    assert.match(security, /opens no pairing window if it still\s+cannot be written/);
    assert.match(security, /An earlier build can have left tokens outside `devices\.json`/);
    assert.match(security, /A token that was copied out of the file before the migration still works\s+afterwards/);
    assert.match(security, /Device tokens are still not rotated and do not expire/);
    assert.doesNotMatch(security, /tokens? (is|are) encrypted|cannot be recovered from the host/i);

    const store = readFileSync(new URL('../src/services/bridge/TokenStore.ts', import.meta.url), 'utf8');
    assert.match(store, /\.update\("psyche-bridge-device-verifier\\0"\)\s+\.update\(Buffer\.from\(token, "utf16le"\)\)/);
    assert.match(store, /const VERIFIER_SHAPE = \/\^\[0-9a-f\]\{64\}\$\/;/);
    assert.match(store, /file: \{ version: 2, devices: \[\] \}/);
    assert.match(store, /file\.version === 1 \|\| file\.version === 2/);
  });
  it('states what the local listeners do before authentication, and that same-user code is not kept out', () => {
    // #506 items 9, 10 and 11, and the loopback token file.
    assert.match(security, /answers 403 to any upgrade request that\s+carries an `Origin` header, whatever its value/);
    assert.match(security, /\| Empty, blank or shorter than 32 characters \| `Invalid daemon token`; the daemon does not start and the file is left as it is \|/);
    assert.match(security, /if the socket cannot be set to `0600` the server closes it, removes it and\s+does not start/);
    assert.match(security, /Any other directory is refused if group or others can write to it, and is\s+never changed/);
    assert.match(security, /`CONTROL_PRE_AUTH_DEADLINE_MS`\s+\(10 s\) is now sent `auth_timeout` and closed/);
    assert.match(security, /\*\*Code running as the same user\.\*\*/);
    assert.doesNotMatch(security, /still never rotated or revoked/);
    assert.match(security, /Neither listener caps the number of unauthenticated connections/);
  });
  it('states how the loopback token is replaced and what a running daemon does about it', () => {
    // #506 item 12.
    assert.match(security, /### 12\. A replaced token stops working, for open connections too/);
    assert.match(security, /`psyche daemon --rotate-token` replaces the token/);
    assert.match(security, /there is no period in which both work for a new\s+connection/);
    assert.match(security, /\*\*The command prints the new token `ROTATE_SETTLE_MS` \(6 s\) later, not at\s+once\.\*\*/);
    assert.match(security, /\*\*A daemon started by an older build still holds the old token\.\*\*/);
    assert.match(security, /a request of its that is still running submits no\s+further control command/);
    assert.match(security, /\| Larger than 4,096 bytes \| `Invalid daemon token: the token file is larger than a daemon token can be`; the daemon does not start/);
    assert.match(security, /is sent `error` with code\s+`token_rotated` and closed with code 4401/);
    assert.match(security, /every `TOKEN_SWEEP_MS` \(5 s\), for every open connection/);
    assert.match(security, /\*\*While it serves, the daemon never creates a token\.\*\*/);
    assert.match(security, /\| A symbolic link, whatever it points at \| `Could not rotate the daemon token: the token file is a symbolic link`; nothing is written through the link and the link is not replaced \|/);
    assert.match(security, /up to 5 s of pane output, workspace changes, and the reply to a\s+request that finishes in that time/);
    assert.match(security, /It is no defence against code running as the same user/);
    assert.match(security, /Rotation is not scheduled and does not happen on its own/);
    // The numbers the document states are the ones the daemon uses.
    const daemon = readFileSync(new URL('../src/daemon/index.ts', import.meta.url), 'utf8');
    const token = readFileSync(new URL('../src/daemon/token.ts', import.meta.url), 'utf8');
    assert.match(daemon, /export const TOKEN_SWEEP_MS = 5_000;/);
    assert.match(daemon, /export const ROTATE_SETTLE_MS = TOKEN_SWEEP_MS \+ 1_000;/);
    assert.match(token, /const UNSETTLED_NS = 2_000_000_000n;/);
    assert.match(daemon, /code: 'token_rotated',/);
    assert.match(daemon, /this\.ws\.close\(4401, 'token rotated'\);/);
    assert.match(token, /const MAX_TOKEN_FILE_BYTES = 4096;/);
    assert.match(token, /const MIN_TOKEN_LENGTH = 32;/);
  });
});
