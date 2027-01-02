# Changelog

## Unreleased

### Added

- A new session appears in the sidebar at once, below the project's other sessions and selected, while its shell is still starting. If it cannot start, the row goes away and the error is shown.
- Sessions can be put in any order: drag a row within its project, or press ⌥↑ or ⌥↓ on it. The order is saved.
- Sessions name themselves after the agent they run, then by the title that agent sets for its terminal. Settings can turn this off.
- Every project heading in the sidebar has a + after its browser button that starts a session in that project.
- Any project can be closed from the project menu in the title bar, also one without sessions. Its button has to be held while it fills, and says how many running terminals it will stop; letting go early closes nothing.

### Changed

- A new session opens in its own column to the right of the panes already open, left of the browser if that is on the right edge. Before, it opened below the focused pane; it still does when another column does not fit.
- Sessions stay where they are in the sidebar. Before, selecting one or a change in its status moved it. The focused session's row has a stronger background.
- Beside an open sidebar, the project selector fills its space instead of changing width with its text. Its menu keeps the sidebar's width when the sidebar is collapsed.
- **Only** in the project menu is now an icon.

### Fixed

- Double-clicking a session's name renames it, whether or not the session is selected. Before, the terminal took the keyboard back and closed the name field.
- Two sessions started at the same moment both keep their pane.
- When a project cannot be closed, the window says why. Before, nothing happened.
- If `tmux` or `ps` hangs while the app looks up what each session runs, the app gives up after a minute and looks up once at a time. Before, more and more lookups waited behind it.
- iOS: a terminal no longer stays blank when its first output reaches the phone just before the answer that opens it.
- iOS: switching quickly between terminals no longer leaves the earlier ones open on the Mac, where after a few of them new terminals could not open. The new terminal also gets the focus, which it could miss before.

## [0.0.6] - 2026-12-25

**Hardening release for the macOS public beta on Apple silicon.** This release adds no features. In the app, Control keys typed in a terminal reach the shell, where ⌃W used to close the whole project; a terminal whose connection failed reconnects instead of being treated as ended; and the app framework moves past a published advisory. In the terminal cockpit run from a source checkout, the iOS pairing bridge and the local daemon are tightened. Keep your saved workspace in place when upgrading.

### Changed

- When the app starts with no project, Add a project opens. It stays closed when the saved workspace could not be restored, so that notice stays in view (#687).
- Terminal output reaches the window as one encoded block per batch instead of a list of numbers, so heavy output takes less work to deliver (#683).
- In the file editor, unquoted YAML numbers, booleans and `null` are colored as values (#700).

### Fixed

- Control-key combinations typed in a terminal reach the shell. Before, ⌃W, the shell's delete-word key, closed the whole project and stopped all of its shells without asking, in a terminal or anywhere else, and ⌃B, ⌃F, ⌃O, ⌃[ and ⌃] were taken by the app. ⌃W no longer closes a project anywhere; ⌘W still does. In a terminal, only ⌃T (new shell) and ⌃1–9 (focus a pane) stay the app's (#716).
- A terminal whose connection failed while its shell kept running shows as disconnected, not exited, and its session row keeps the word "disconnected" whole. Retry in the pane menu reconnects the same shell. If the app cannot tell whether a shell is still running, Retry checks again before it starts a new one, and Stop cancels a Retry that is still checking (#645, #705).
- If the app's terminal socket file is missing, restored terminals can still be retried or closed (#645).
- If removing a project stops a shell but the workspace cannot be saved, the pane comes back with a working Retry (#645).

### Security

In the app:

- The app framework moves to Tauri 2.11.6. Large responses on Tauri's internal channel are bound to the web view they were made for, so one web view cannot read or drain another's (GHSA-w28w-mhc8-qvjv, high) (#696).
- Five Rust libraries in the app move outside their published advisories: zerovec, rustix, url, bumpalo, and quick-xml by way of plist 1.10. Review rated each one's reach in the app as low (#702).
- Code scanning flagged a test whose failure message printed the value it checked. It no longer does; no app code changed (#688).

In the terminal cockpit, run from a source checkout:

- The WebSocket library under the iOS pairing bridge and the local daemon moves to ws 8.23.4, outside four high-severity denial-of-service advisories published by the library's repository (#700).
- The terminal UI's es-toolkit moves to 1.53.2, outside GHSA-mc5p-3gj7-h877 (high) (#694).
- A pane-spawn request's idempotency key is kept per paired device. Spawning a pane from a device is not enabled yet; this prepares the bridge for it (#633).
- The bridge compares device tokens by digest, and compares every paired device's record (#634).
- The local daemon refuses WebSocket connections from web pages. It no longer replaces a token file it cannot read, or one that is empty or too short: it stops with an error and leaves the file as it is. Restore the file, or delete it to create a new token (#635).
- The control socket's folder is checked before the socket listens, and the control server stops if the socket cannot be restricted to you. A connection that has not authenticated within ten seconds is closed (#635).

### Upgrade and rollback

Save your work and quit the previous app before opening 0.0.6. Keep a backup of the workspace. The workspace, settings, paired-device and daemon token formats are unchanged. The DMG updates only the app: if you run the terminal cockpit, the pairing bridge or the local daemon from a source checkout, update that checkout to `v0.0.6` separately. If you need to roll back, verify the 0.0.5 DMG against its published checksums and replace only the app. On 0.0.5, check that a shell has stopped before you use Retry, because 0.0.5 can mistake a lost connection for an exit and try to start a second session. Do not press ⌃W on 0.0.5: in a terminal or anywhere else, it closes the whole project. Intel qualification is pending.

### Known Limitations

- For `claude`, `opencode`, `codex`, `gemini`, `qwen`, `pi`, `cursor`, and `copilot`, other processes running as the same macOS user can read the initial prompt on the command line. Do not put a secret in an initial prompt for these agents. See [Agent prompt transport](https://github.com/OpenCoven/psyche-build/blob/v0.0.6/docs/AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta) (#523).
- The macOS app does not check for updates. It has no update signing key, so it makes no update request and shows no update notice. Run `brew upgrade --cask psyche-build` or download the DMG and verify it against the release’s `SHA256SUMS` (#477).
- Creating a support bundle from Settings requires Node.js. The bundle omits terminal content and authoritative receipt data. Its snapshots are unverified (#476).
- Cloning a private repository needs GitHub sign-in on the Mac, through Git's own credentials (#674).
- If the app quits during a clone, a hidden `.psyche-clone-` folder can stay in the projects location. You can delete it (#674).
- The browser pane does not handle downloads. Pop-up sign-in windows that message the page that opened them may not work (#674).
- Suggestions list only files and folders inside the project (#674).
- An agent CLI outside the known list shows as a plain shell (#674).
- Three items from the security review of the pairing bridge and the local daemon stay open, all in the terminal cockpit run from a source checkout. The local daemon's token cannot be rotated or revoked yet. Paired devices' tokens are stored as issued, not as one-way verifiers. Revoking a device while it is connecting can leave that one connection open until it disconnects (#506).
- Four Rust libraries keep published advisories. curve25519-dalek's applies only to builds made with a nightly compiler for AVX-512, and release builds use stable Rust. bit-vec and block-buffer have low-severity advisories that no compatible release fixes yet. icu_normalizer's low-severity fix waits for a larger update of its library family, and no locked library calls the affected functions (#702).
- Three major dependency updates wait for a later release: p-queue 10 for the source-checkout CLI (#659), and windows 0.62 (#653) and webview2-com 0.39 (#487), which build only for Windows. No open alert involves them.

### TestFlight: What to Test

This release targets macOS and uploads no iOS build. It adds no new iOS test scope; the pairing test scope noted for 0.0.5 still applies to the next iOS build.

## [0.0.5] - 2026-12-17

**macOS public beta for Apple silicon.** This release reworks the cockpit around projects and shells. You can add a project from GitHub, choose which projects the sidebar shows, see which agent CLI each shell runs, follow links in the browser pane, and take suggestions as you type at a shell prompt. Keep your saved workspace in place when upgrading.

### Added

- Add a project from a GitHub URL, `owner/repo` or a folder with ⌘O. A copy is cloned into a location you pick, starting from a default set in Settings. A folder without Git can have Git set up in it, and a new project opens a session right away (#674).
- The project selector in the title bar shows one project, several or all of them. The sidebar and canvas follow it (#674).
- Session rows and pane headers show a logo for the agent CLI running in a shell, such as Claude Code, Codex, Coven, Grok or OpenCode (#674).
- Suggestions as you type at a shell prompt, from commands run in that project since the app opened, files and folders in the project, and `package.json` scripts. → takes a suggestion, ⌥→ takes one word, and Tab takes it when exactly one file fits. Turn it off in Settings (#674).

### Changed

- The sidebar lists projects, then their sessions. Each session row shows its branch and whether it has uncommitted changes. A project row offers Show for hidden panes and a browser toggle (#674).
- New session starts a shell in the current project, named "session 1", "session 2" and so on. Focus sets, the agent picker and its ⌘D shortcut are gone. Agent sessions you already have still restore (#674).
- The focused pane is marked by its border only; other panes no longer dim. The sidebar toggle stays at the left edge, and the window buttons hide while the sidebar is collapsed (#674).
- The browser pane opens full height on the right. Followed links, redirects, form posts and links that open a new window load in it, and ⌘D reaches the page (#674, #676).
- Two open projects with the same name show the folder each is in. On a narrow window, long branch names shorten before session names do, and a session row keeps its agent's name whole (#678).
- Settings opens on Close, so Enter right away cannot open a folder picker. Shell suggestions are easier to read (#680).
- In the terminal cockpit, `:pair` lists the addresses, port and full certificate fingerprint for pairing the iOS companion over Tailscale. On macOS, pressing **c** copies the address with the fingerprint (#669).

### Security

- Git setup and cloning answer only the window that asked and only folders you picked for it. A copy already at the clone location opens only after you confirm it (#674).
- Suggestions never offer or type a file name that holds control, invisible or reordering characters, so a file name cannot type more than it shows (#674).

### Upgrade and rollback

Save your work and quit the previous app before opening 0.0.5. Keep a backup of the workspace. The workspace format is unchanged. Settings gain the project selection, the projects location and the suggestions switch. 0.0.4 ignores them and drops them the next time it saves settings, so after a rollback they return to their defaults. If you need to roll back, verify the 0.0.4 DMG against its published checksums and replace only the app. Intel qualification is pending.

### Known Limitations

- For `claude`, `opencode`, `codex`, `gemini`, `qwen`, `pi`, `cursor`, and `copilot`, other processes running as the same macOS user can read the initial prompt on the command line. Do not put a secret in an initial prompt for these agents. See [Agent prompt transport](https://github.com/OpenCoven/psyche-build/blob/v0.0.5/docs/AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta) (#523).
- The macOS app does not check for updates. It has no update signing key, so it makes no update request and shows no update notice. Run `brew upgrade --cask psyche-build` or download the DMG and verify it against the release’s `SHA256SUMS` (#477).
- Creating a support bundle from Settings requires Node.js. The bundle omits terminal content and authoritative receipt data. Its snapshots are unverified (#476).
- Cloning a private repository needs GitHub sign-in on the Mac, through Git's own credentials (#674).
- If the app quits during a clone, a hidden `.psyche-clone-` folder can stay in the projects location. You can delete it (#674).
- The browser pane does not handle downloads. Pop-up sign-in windows that message the page that opened them may not work (#674).
- Suggestions list only files and folders inside the project (#674).
- An agent CLI outside the known list shows as a plain shell (#674).

### TestFlight: What to Test

This release targets macOS and uploads no iOS build. #669 changes how the iOS companion pairs with a Mac, so the next iOS build carries that test scope: pasting the whole `wss://` line from `:pair` with its fingerprint, entering the six-digit code, using the Mac's MagicDNS name, reconnecting at launch, refusing a changed certificate for a known Mac, and revoking a pairing with `:devices`.

## [0.0.4] - 2026-12-17

**macOS public beta for Apple silicon.** This patch fixes a launch freeze in 0.0.3 when restoring projects with many Git worktrees. Keep your saved workspace in place when upgrading.

### Fixed

- The window stays responsive while Git lists worktrees. You can use the restored workspace while Git checks for local changes in the background. The ± badges can take longer to appear on large repositories (#646, #650).
- The app now runs terminal discovery, terminal capture and agent skill discovery in the background during startup (#650).

### Changed

- The compact title bar has a switch between Sessions and Files. Use the project row to show or hide panes. Agent controls are in the composer (#647).

### Security

- The bridge withholds the project name until authentication and keeps host error details out of client responses. It stops on unreadable identity or device records instead of treating them as missing (#630, #632).

### Upgrade and rollback

Save your work and quit the previous app before opening 0.0.4. Keep a backup of the workspace. If you need to roll back, verify the previous DMG against its published checksums and replace only the app. Version 0.0.3 can freeze again on large workspaces. Intel qualification is pending.

### Known Limitations

- For `claude`, `opencode`, `codex`, `gemini`, `qwen`, `pi`, `cursor`, and `copilot`, other processes running as the same macOS user can read the initial prompt on the command line. Do not put a secret in an initial prompt for these agents. See [Agent prompt transport](https://github.com/OpenCoven/psyche-build/blob/v0.0.4/docs/AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta) (#523).
- The macOS app does not check for updates. It has no update signing key, so it makes no update request and shows no update notice. Run `brew upgrade --cask psyche-build` or download the DMG and verify it against the release’s `SHA256SUMS` (#477).
- Creating a support bundle from Settings requires Node.js. The bundle omits terminal content and authoritative receipt data. Its snapshots are unverified (#476).

### TestFlight: What to Test

This patch targets macOS. There is no new iOS test scope.

## [0.0.3] - 2026-11-16

**macOS public beta for Apple silicon.** The heading retains the date of the November changelog update (#589). Intel qualification is deferred. Automatic update checks are disabled.

### Added

- The desktop app can check a signed update manifest on launch and at most once a day, verify its Ed25519 signature against the embedded key set, and show a notify-only banner when a newer release exists. It never downloads or installs anything (#529, #530). This release embeds no update signing key, so the check is off. See Known Limitations.
- Releases sign `update-manifest.json` when a current signing key is provisioned, and open the Homebrew Cask bump as a verified tap pull request instead of pushing to the tap (#527, #528).
- The non-publishing candidate workflow runs from `main` and builds an exact commit on `main` without creating a tag or release (#526).
- Support bundles collect installed-provider, pane-lifecycle, and updater state (#467, #483), and have a production CLI with persistence (#462). The command lists what a bundle does not collect, and the support-bundle document gives the reason for each (#584).
- The persisted project config is versioned and its read path is gated (#464).
- The desktop app can create a support bundle for the open project from Settings, without a source checkout or an installed CLI (#585, #623). It needs Node.js. See Known Limitations.
- Press ⌘⇧K to show the composer. Escape or ⌘⇧K dismisses it. ⌘K clears the scrollback of the focused terminal, as it does in Terminal and iTerm (#535, #622).

### Changed

- Updated the locked desktop Rust dependencies env_logger, getrandom, serde, serde_json and sha2 (#641).
- The desktop app has one appearance, the Coven design: a dark canvas, the workspace as an inset card beside the sidebar, and bundled Inter, EB Garamond and JetBrains Mono. The theme, vibrancy and opacity controls are removed; a saved choice of any of them resolves to the new appearance (#623).
- Keyboard shortcuts and the support bundle are in one Settings dialog, opened with ⌘, or from the foot of the sidebar. It replaces the Help overlay (#623).
- The sidebar's session type filter is removed, so a saved filter can no longer hide sessions with no way to reset it (#623).
- Projects, branches, sessions and files are drawn as one branched tree whose groups fold in place. The motion is off when the system asks for reduced motion (#624).

### Fixed

- Terminal apps that query the terminal background (OSC 11), such as Claude Code's prompt and Codex's text shading, now receive the pane's visible colour instead of black (#536).
- The CLI updater no longer consults a package registry the CLI is not published to (#502, #525).
- The launcher pastes prompts for `cline` and `crush`, sends them on standard input to `amp`, and starts `coven-code` without a prompt. Eight other agents receive prompts on their command line. See Known Limitations before entering sensitive information. The pane shell probe no longer blocks and the launcher uses the pane's shell syntax (#511, #522, #523, #524).
- An agent CLI that fails at launch inside a live shell is classified as failed (#484). An orphaned pane is reported once and a pane mid-creation is never adopted (#520).
- A half-removed worktree enters `recovery_required` (#512). Full state storage keeps the prior state whole (#513). Unreadable recovery files are quarantined instead of throwing (#460).
- Bridge v2 `subscribePane` and `sendInput` are scoped to published panes (#507).
- iOS keeps a lost consequential-action outcome explicitly unknown and separates an undispatched control request from an in-flight one (#466, #469).
- A project lease request is no longer refused because the project's canonical root is longer than 128 bytes (#565, #578).
- The desktop app finds installed agents when it is opened from Finder, and a Coven session it launches no longer inherits another session's variables (#607).
- When the workspace cannot be saved, for example on a full or read-only state directory, the desktop app says the changes are unsaved and offers **Retry save**. Before, it showed nothing and came back with the earlier selection after a restart (#607).
- Closing a terminal's view of a durable tmux session no longer types Enter and Ctrl-D into that session, which could end its shell (#620).
- On reload the desktop checks access to previously authorized projects and reconnects their live terminals (#625, #636). If you close a pane or its shell exits during a delayed retry, the app cancels the retry. A failed close leaves the live session available for Retry.
- The app pauses workspace saving if startup fails, a project cannot reopen, a pane’s folder now points elsewhere or a saved pane cannot be restored safely (#636). Check the project limit and make sure each path still points to its original folder. Let any support bundle finish, then quit and reopen the app. **Replace saved workspace** discards the earlier saved layout and saves only what is open now. Use it only if you intend to discard the missing entries.
- The desktop sidebar lists only the Coven sessions Psyche Build launched, and no longer reports a load failure when it has launched none (#621).

### Security

- Added Dependabot, CodeQL, and dependency review (#481), and CI now fails any change whose release versions disagree (#482).
- The LAN bridge allows five minutes for authentication. It limits pending connections to 32 total and four per address. A frame sent before authentication may be at most 4 KiB. Authenticated sessions are not counted or closed by these limits. See [Bridge security](docs/BRIDGE-SECURITY.md) for what the limits do not cover (#556, #558, #562).
- Fixed four code-scanning findings in control-plane logging and hooks-guide generation (#559).
- Git and tmux now run from argument vectors and never through a shell in pane creation, pane restore, merge, hooks setup, and the tmux service, so a branch name, pane title, commit message, path, or typed text is passed as data and is not parsed as a command (#554).
- The TUI passes separate arguments when it checks, starts and attaches to tmux sessions. Hook invocation and opening files in Windows Explorer also avoid constructing shell commands from names and paths (#602, #614, #628, #637, #638, #639).
- The root lockfile resolves `cross-spawn`, a development-only dependency, to 7.1.2, which closes one critical and two high advisories against 7.0.6 (#627).

### Documentation

- The bridge security and agent-surface documents now state what production enforces and refuses (#547, #568).
- Added the acceptance manifest contract and runbook for the beta candidate pass, [Beta acceptance](docs/BETA-ACCEPTANCE.md) (#582).
- Planning moved from Beads to GitHub Issues and the Psyche Build Project (#473). `docs/TRACKER.md` is the new tracker contract. The Beads archive is recorded in `docs/working-records/beads-retirement-2026-10.md`.

### Upgrade and rollback

- Back up work and workspace state before upgrading from `v0.0.2`. The app retains earlier appearance and session filter preferences for rollback. To return to `v0.0.2`, verify the older installer against its published checksums, replace only the app, then check project access, live panes, pending edits and saved preferences. If recovery is required, keep both state copies.

### Separate iOS testing

The following internal test plan applies only to iOS. This macOS beta does not provide TestFlight access.

### TestFlight: What to Test

- Pair with a desktop host and send a pane action; confirm a lost connection shows the outcome as unknown rather than failed or succeeded.
- Queue a control request while offline and confirm it is shown as not yet sent, distinct from one in flight.

### Known Limitations

- For `claude`, `opencode`, `codex`, `gemini`, `qwen`, `pi`, `cursor`, and `copilot`, the initial prompt is part of the agent's command line while the agent runs, so any process of the same macOS user can read it. Do not put a secret in an initial prompt for these agents. See [Agent prompt transport](docs/AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta) (#523).
- The macOS app does not check for updates. It is built with no update signing key, so it makes no update request and shows no update notice. Update with `brew upgrade --cask psyche-build`, or download the new DMG and check it against the release's `SHA256SUMS` (#477).
- In current source builds, creating a support bundle from Settings requires the supported Node.js prerequisite. Missing Node produces visible guidance. Terminal content and authoritative receipt data are omitted, and snapshots remain unverified. This source capability does not change previously released artifacts (#476).

## [0.0.2] - 2026-08-28

### Changed

- The Coven launcher now opens the bare Coven CLI (`coven`) across the TUI,
  daemon, conflict-resolution, and native desktop paths instead of entering
  `coven code`. The stable internal configuration ID remains `coven-code`.
- The native Coven theme now uses graphite surfaces with restrained violet
  focus accents, and performance diagnostics consistently show a dropped-frame
  value when frame timing is available.
- Repository planning now publishes from the canonical Beads store through a
  bounded managed-Project synchronizer with repeatable offline drift checks.
- Contributor, security, support, agent-operation, and Psyche compatibility
  contracts are now explicit and covered by repository checks.

### Fixed

- Files-pane toolbar controls no longer transfer focus to the pane canvas
  before their button action runs.
- Native Git history inspection now isolates repository, global, and system Git
  configuration so a project cannot redirect the read-only log operation.
- Restored Coven panes discard legacy code-mode session IDs and names before
  relaunching the bare CLI.

### TestFlight: What to Test

- Open a project and launch Coven CLI from the agent picker. Confirm it starts
  with the bare `coven` command and does not attempt to resume a generated
  session ID.
- Use the Files pane toolbar and confirm each control runs without moving focus
  into the pane canvas first.
- Inspect Git history in ordinary and bare repositories and confirm the log
  remains bounded to the selected repository.

## [0.0.1] - 2026-08-23

### Performance

- The direct-distributed macOS desktop app now opts its Tauri WKWebViews into
  the display's native refresh rate. WebKit otherwise limits
  `requestAnimationFrame` to about 60 Hz on macOS 13–15, even on ProMotion and
  high-refresh external displays. The opt-in is deliberately confined to the
  notarized DMG/Homebrew distribution and has no effect on other platforms.

### Security

- Added project-scoped agent control for registered panes and browser tabs with
  exact resource generations, task-bound capability leases, approve-once risky
  actions, operator revocation, and no whole-desktop fallback.
- Browser automation now uses bounded semantic snapshots and typed actions.
  Submit-capable actions bind captured form method/destination; approved scripts
  are limited to 64 KiB source, five seconds, and 256 KiB JSON results. Each
  approved script now runs in a fresh native WebKit content world so it cannot
  poison the page automation realm or a later approved invocation.
- Revoked approved browser-script authority at invocation completion by moving
  approved source into a one-shot Worker and applying only validated
  synchronous DOM mutation plans.
- Durable agent-control journal events and journaled receipts now contain
  allowlisted metadata only. Terminal output, semantic/page contents,
  screenshots, secret values, raw scripts, cookies, headers, absolute/full paths
  or unredacted path components, and provider error details are not persisted.
  Approval context may retain only a redacted basename and redacted target
  description. Live in-memory control state may retain exact operational
  resource IDs until owner restart.
- The bridge and daemon no longer accept a tmux pane id that is not a real
  pane id. Control mode is line-oriented, so a pane id containing a newline
  used to end the intended command and start another one — reaching
  `run-shell`, and so arbitrary commands as the user — from any paired device
  or daemon client.
- Pane operations on the loopback daemon now stay inside the project the daemon
  is scoped to. `panes.attach`, `panes.focus`, and `panes.kill` previously took
  a raw tmux pane id, letting a client authorized for one project read output
  from and type into any tmux pane on the machine.
- LAN pairing now closes the window after five wrong codes and reports
  `too_many_attempts`. A six-digit code with unlimited guesses was brute-forceable
  inside its own five-minute window, and pairing grants a durable device token.
- Pairing codes and daemon tokens are compared in constant time, and
  `PairingFlow` now reports why an attempt failed instead of leaving the caller
  to infer it — an expired window is reported as expired, not as a spent
  attempt budget.
- Keystroke payloads are validated as canonical base64 before decoding.
  `Buffer.from(str, 'base64')` never throws — it silently drops characters
  outside the alphabet — so the previous `try`/`catch` was dead code and
  malformed input reached the terminal as mangled bytes.
- Both servers cap client frames at 1 MiB, the daemon disconnects connections
  that never authenticate, and a connection may hold at most 64 attached streams.

### Reliability

- Neither server can be taken down by a single client frame any more: socket and
  listener `error` events are handled, async dispatch failures answer with an
  error frame instead of crashing the process, and malformed requests are
  rejected rather than thrown. `panes.attach` with no pane id was a one-frame
  denial of service.
- A pane's output stream now costs one shared emitter listener per connection
  rather than one per attached pane, which removes a listener leak and the
  spurious "possible memory leak" warnings that came with it.
- `.psyche/psyche.config.json` — the pane registry — is written atomically, and
  a read that fails for any reason other than "the file does not exist" is now
  an error. Previously an unreadable or corrupt config was silently replaced
  with an empty one on the next write, erasing every pane, worktree path, and
  branch name in the project.
- Opening a Coven session and patching pane metadata now go through the same
  mutation lock as pane spawning, so concurrent operations no longer drop each
  other's panes.

### Documentation

- Added [Bridge and daemon security model](./docs/BRIDGE-SECURITY.md).

### Orchestration

- Run parallel coding agents in isolated git worktrees and tmux lanes, with clear orchestration for review, handoff, and completion.

### Coven Connectivity

- Pair with Coven hosts, browse active sessions, and control remote tmux panes from the workspace.

### macOS Workspace

- Native macOS workspace with a syntax-highlighted CodeMirror editor and a bounded, virtualized diff viewer for large changes.
- Personalize themes and backgrounds, with accessibility-aware controls, notifications, and clear operator feedback.

### iOS Cockpit

- iOS cockpit foundation for protocol and connection work, with compact navigation for smaller screens.
- The current iOS experience is demo-first while the remote-control workflow matures; source and simulator behavior do not establish live TestFlight availability.

### Distribution targets

- The public macOS release consists of signed and notarized dual-architecture DMGs, checksums, and a Homebrew Cask that points to those exact verified assets.
- The planned iOS delivery is an independently gated internal TestFlight companion for authorized OpenCoven testers.

### TestFlight: What to Test

#### Launch and navigation

- Launch the app and verify that navigation is clear at both compact and regular widths.
- Rotate the device and confirm the compact navigation remains usable.

#### Host and pane browsing

- Open the host-pairing UI, then browse available terminals and panes after pairing.
- Treat remote interactions as a demo-first preview; production iOS remote control is not yet available.

### Known Limitations

- This repository does not currently claim a live TestFlight build; internal distribution remains pending #200.
- There is no Windows or Linux application in this release.
