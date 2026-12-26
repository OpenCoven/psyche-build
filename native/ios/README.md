# Psyche Build for iOS

Psyche Build is a native iOS companion with bundle identifier `ai.opencoven.psyche-ios`. Production uses a shared v3 transport, request client, workspace store, remote-action store, paired-host store and connection manager. It attempts to reconnect to the selected host at launch. Previews and UI fixtures stay disconnected.

## Pair over Tailscale

1. Connect the Mac and iPhone to the same tailnet. Check that the phone can reach the Mac on the bridge’s TCP port.
2. Run `:pair` in the Psyche Build terminal cockpit on the Mac. The Tauri desktop window does not host this bridge. Match the IP to the Mac in Tailscale. Press **n** to cycle through candidates if needed, then **c** to copy just the address on macOS. Other VPNs can use the same address range.
3. In iOS, open **Settings → Pair a host**. Paste the entire `wss://` line from your trusted Mac, including the port and SHA-256 fingerprint after `#`. You can substitute the Mac’s fully qualified MagicDNS name ending in `.ts.net` for the IPv4 address. Keep the port and pin intact.
4. Enter the separate six-digit code and tap **Pair**. A window lasts five minutes and closes on success or after five failed attempts. Only a confirmed workspace completes the screen. Use `:devices` on the Mac to inspect or revoke a pairing if the exchange was interrupted.

The bridge uses its existing direct TLS listener. No Serve or Funnel configuration is required. The listener remains reachable on other IPv4 interfaces, subject to the Mac’s network policy. The address is a routing hint and the pin must come from the trusted Mac. Tailscale membership alone grants no workspace access. The app verifies the exact certificate before sending the code, stores the resulting credential in Keychain, and refuses a changed pin for a known host. The terminal session chooses a fresh port and server ID on startup. After a restart, use the new `:pair` details and review old devices.

Remote pane actions remain host-owned: the native `RemoteActionStore` uses the
same request client as `WorkspaceStore`, and `AppModel` exposes that one store
through the SwiftUI environment. Native action surfaces must use this shared
store rather than constructing a second transport or bypassing the host's
validation, confirmation, choice, and review sessions. Fixture roots use a
disconnected store so action-state UI can be tested without network access.

## Following a host connection

Start with [ConnectionManager](PsycheCore/Sources/PsycheCore/Connection/ConnectionManager.swift) and the matching scenarios in [ConnectionManagerTests](PsycheCore/Tests/PsycheCoreTests/ConnectionManagerTests.swift). A connection generation owns one reader. An awaited operation can resume after disconnect, so follow the generation checks through each stage.

| Stage | Code to follow | Scenario to run |
| --- | --- | --- |
| Connect and negotiate | `connect` starts a readiness flow. A provisional welcome leaves the reader waiting for v3. | `testRealHostProvisionalV2WelcomeWaitsForNegotiatedV3Welcome` |
| Establish identity | `advanceReadinessAfterWelcome` commits identity for a stored token. A new pairing waits for acceptance in `commitPairedHost`. | `testStoredHostReconnectCommitsIdentityBeforeAnyWorkspaceBecomesVisible` |
| Accept a snapshot | `requestInitialSnapshotIfAuthorized` requests host state. Follow `applyReadinessSnapshot` into ready host selection. | `testPreReadySnapshotFailurePreservesPreviousSelection` |
| Publish a selection | In `publishReadyHostSelection`, distinguish a pending selection from a finalized selection. Trace rollback and compensation when a generation retires during the write. | `testDisconnectDuringReadyHostSelectionCannotLeaveReadinessLive` and `testDisconnectAfterReadyHostSelectionFinalizesKeepsTheNewHost` |
| Recover or retire | `requestSnapshotIfNeeded` coalesces recovery. `tearDownActiveConnection` ends the flow. A workspace that was ready can remain visible as stale. | `testStaleRecoverySnapshotFromPriorGenerationCannotMutateReconnect` and `testConnectionLossAfterReadyKeepsTheWorkspaceVisibleButStale` |

## Workspace persistence and recovery

The host-keyed workspace cache is presentation data, never readiness or action
authority. Restored state stays stale until a fresh host snapshot is accepted.
Credentials remain in the secure paired-host store, not the cache. Drafts and
workspace metadata are sensitive; neither cache bytes nor preserved records
belong in diagnostics, logs, or support uploads.

Reads consume at most the configured encoded limit (256 KiB by default) plus
one detection byte, using a no-follow regular-file handle. Missing, unsafe,
unreadable, malformed, and oversized records remain distinct failure cases.
Settings displays sanitized saving failures independently of connection errors.
A missing workspace is not permission to delete a host's saved drafts.

A fresh authoritative snapshot may recover malformed, unsupported-version, or
oversized cache data only after preserving and verifying the original bytes
locally. The app keeps up to three preservation records, each at most 1 MiB,
with the same complete-until-first-authentication protection as the cache and
excluded from backup. It does not evict or truncate old drafts to make room.
Byte-matching records left by an interrupted preservation attempt are not
assumed complete: new and reused copies must finish descriptor-bound protection,
backup-exclusion verification, and synchronization before replacing the original.
Larger records, unsafe paths, unreadable files, exhausted preservation slots,
or failed preservation leave the original cache untouched and require help
preserving the app data before retrying. Removing a host record is not a
recovery operation.

After a successful save the saving error clears; a separate Settings notice
explains that preserved drafts were not restored. That notice alone is not
proof that saving resumed. Dismissing it never deletes preserved data;
the notice returns on relaunch while preserved records exist. There is no
automatic import, deletion, or upload of those records. Keep the installation
and app data when requesting operator-assisted recovery; do not reinstall to
clear an error. Simulator tests exercise these flows and protection API usage,
not physical-device at-rest protection, locked-device behavior, or distribution.

The `v0.0.1` release identity is `Psyche Build` `0.0.1 (1)`. Distribution is
internal TestFlight only for authorized OpenCoven testers. It is not an
external TestFlight or public App Store release, and installation is possible
only if that exact build is available to the tester's account.

`project.yml` is the authoritative Xcode project and app metadata source.
XcodeGen writes the committed `PsycheApp/Resources/Info.plist`, including the
`$(PSYCHE_RELEASE_SHA)` placeholder, and the committed `Psyche.xcodeproj`.
Xcode substitutes the build setting when it processes the plist. Ordinary
builds may record empty provenance; a production archive must pass and validate
the exact commit SHA. Both generated outputs must remain deterministic under
XcodeGen 2.45.4. The pinned distribution SHA-256 is
`090ec29491aad50aec10631bf6e62253fed733c50f3aab0f5ffc86bc170bdbef`.

From the repository root, regenerate or verify the project with:

```sh
pnpm ios:project:generate
pnpm ios:project:check
```

Build, test, install, and launch from the repository root with:

```sh
xcodebuild -project native/ios/Psyche.xcodeproj -scheme PsycheCore -destination 'platform=iOS Simulator,name=iPhone 16 Pro' -derivedDataPath native/ios/.build test
xcodebuild -project native/ios/Psyche.xcodeproj -scheme PsycheApp -destination 'platform=iOS Simulator,name=iPhone 16 Pro' -derivedDataPath native/ios/.build build
xcrun simctl boot "iPhone 16 Pro"
xcrun simctl install "iPhone 16 Pro" "$PWD/native/ios/.build/Build/Products/Debug-iphonesimulator/Psyche Build.app"
xcrun simctl launch "iPhone 16 Pro" ai.opencoven.psyche-ios
```

Run the UI test with:

```sh
xcodebuild -project native/ios/Psyche.xcodeproj -scheme PsycheApp -destination 'platform=iOS Simulator,name=iPhone 16 Pro' -derivedDataPath native/ios/.build test
```

`ExportOptions.plist` is intentionally restricted to internal TestFlight
testing and automatic signing. No Apple development team ID is checked in;
provide signing-team configuration only in the authorized release environment.
This repository does not claim live TestFlight availability.
