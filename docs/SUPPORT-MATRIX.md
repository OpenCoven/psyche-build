# Psyche Build support matrix

**Status:** Active release contract

**Applies to:** the accepted `v0.0.1` baseline, separately published `v0.0.2`
artifacts, and current source; publication does not transfer acceptance

**Roadmap:** [ROADMAP.md](./ROADMAP.md)

This document defines what Psyche Build may claim as supported. A feature is
not supported merely because source exists, a simulator passes, or a platform
compiles. Support requires an intentional distribution path, documented user
contract, executable validation, and an owned recovery path.

## Status vocabulary

| Status | Meaning |
|---|---|
| **Supported** | Intended for real use in the named distribution, covered by acceptance evidence, and owned for recovery |
| **Source-supported** | Supported from a repository checkout for contributors or operators; not separately distributed |
| **Internal beta** | Available only to authorized internal testers, with distributed-build evidence; behavior and distribution may change |
| **Compile-only** | CI checks compilation compatibility; no application artifact, install path, or support commitment is published |
| **Optional integration** | Extends a complete standalone product through a typed, bounded interface and fails in isolation when unavailable |
| **Planned** | Roadmapped but not a current product or availability claim |
| **Unavailable** | Deliberately not distributed or supported in this release |

## Distribution surfaces

| Surface | `v0.0.1` status | Contract |
|---|---|---|
| macOS native application | **Supported** | Signed and notarized Apple Silicon and Intel DMGs, checksums, stable [GitHub Release](https://github.com/OpenCoven/psyche-build/releases/tag/v0.0.1), and native [Homebrew Cask](https://github.com/OpenCoven/homebrew-tap/blob/main/Casks/psyche-build.rb) |
| TUI / Node CLI from source checkout | **Source-supported** | Contributor/operator interface invoked from the repository checkout; its package archive is validated |
| npm package | **Unavailable** | `psyche-build` is not published as an npm release for `v0.0.1` |
| iOS application | **Planned internal beta pending #200** | No live TestFlight availability is claimed until an immutable distributed build and physical-device acceptance are linked from #200 |
| External TestFlight | **Unavailable** | Not part of the first delivery contract |
| Public App Store | **Unavailable** | Not part of the first delivery contract |
| Windows application | **Compile-only** | Cross-platform compilation compatibility is retained as evidence; no public installer or supported application is shipped |
| Linux application | **Compile-only** | Cross-platform compilation compatibility is retained as evidence; no public package or supported application is shipped |
| Android application | **Unavailable** | No release artifact or supported runtime |
| Browser-hosted application | **Unavailable** | Psyche Build is not currently a hosted web product |
| Cloud execution / hosted terminals | **Planned** | Future work only; not required for local use or the first release |

The `v0.0.1` macOS release was published on 2026-08-23 from commit
`57c6c71bd5264fde960b062e95de278c8438c94f`. Publication evidence includes the
successful
[release workflow](https://github.com/OpenCoven/psyche-build/actions/runs/32629730508),
the immutable release assets, and the public tap Cask. [#194](https://github.com/OpenCoven/psyche-build/issues/194)
and [#203](https://github.com/OpenCoven/psyche-build/issues/203) are closed.

The product contract keeps iOS-only failures off an explicitly selected
desktop-only macOS release while retaining shared validation and every iOS gate
for coordinated releases. The verified desktop-only publication skipped iOS
distribution while preserving shared validation. iOS remains a separate
planned surface rather than a macOS prerequisite.

## Core capability contract

### Separate publication and installation state

The [v0.0.2 release](https://github.com/OpenCoven/psyche-build/releases/tag/v0.0.2)
was published on 2026-08-31 from signed tag source
`a4546f45bb0ee05cfbb388a0fc5f9e951596be51`, with both macOS DMGs and
checksums. [Release run 33311851717](https://github.com/OpenCoven/psyche-build/actions/runs/33311851717)
completed desktop publication and skipped iOS upload.

Since homebrew-tap commit `2247c1d5` (2026-09-26) the Homebrew Cask selects `0.0.2`, and its checksums match the release `SHA256SUMS`. The distribution
table above records the `v0.0.1` accepted baseline. The `v0.0.2` DMGs require
their own operator and upgrade/rollback evidence; publication does not supply
operator acceptance (now owned by #474) or change iOS availability.
See [release acceptance](./RELEASE-ACCEPTANCE.md#v002-publication-is-separate-from-acceptance)
for the source, workflow, and pinned Cask distinction.

### Capability boundaries

| Capability | macOS / source status | iOS status | Notes |
|---|---|---|---|
| Open and manage explicit projects | Supported / source-supported | Planned observation pending #200 | Project identity and canonical scope must be proven |
| Plain terminal panes | Supported / source-supported | Planned control where wired | Does not require an agent CLI |
| Agent-backed panes | Supported / source-supported | Planned observation/control where wired | Requires an installed supported launcher; absence must not disable plain terminals |
| Git worktree isolation | Supported / source-supported | Planned observation | Cleanup remains explicit; a pane close must not silently delete the only copy of work |
| Multi-project cockpit | Supported / source-supported | Planned workspace view | Project ownership and active scope remain explicit |
| File browsing and bounded diff inspection | Supported / source-supported | Not a first mobile-beta claim unless separately accepted | Large content must remain bounded |
| Ritual discovery and launch | Supported from source where current paths are accepted | Blocked pending #242 execution and capability-gated controls; PR #322 publishes bounded ritual metadata on `main` only | Fixtures, simulator menus, or a merged publication slice do not establish production mobile support |
| Merge, pull request, and cleanup workflows | Supported / source-supported | Not a first mobile-beta claim unless explicitly accepted | Consequential effects remain operator-visible and explicit |
| Pane/browser control over MCP: list resources, request a lease, read action status | Source-supported bounded interface | Not a direct mobile claim | Requires project scope and an authenticated task binding |
| Pane/browser control over MCP: lease grant, approve-once, browser provider registration, and every leased pane or browser operation | **Unavailable** | Not a direct mobile claim | The production owner refuses operator commands with `operator_authority_unavailable` and provider registration with `provider_authority_unavailable`, so no lease is ever granted. The source and tests implement the contract; a native user-presence approval broker is a prerequisite. See [Agent surface control](./AGENT-SURFACE-CONTROL.md#production-availability) |
| Local daemon / bridge | Source-supported and used by companion paths | Planned companion path | Unavailable optional providers fail closed without disabling core local workflows |
| Bonjour host discovery | Not a desktop product claim | Parser/discovery adapter source only; production connect flow planned under i7c.11/#200 | Validates advertised identity metadata for local discovery; it is not identity, authority, a production caller, or the remote-connectivity architecture |
| Remote/off-LAN continuity | Planned | Planned under #200 | Must preserve identity and authority across transport changes |
| Diagnostics/support bundle | Source includes the v1 CLI and Settings → Create support bundle (#476), bounded persistence, existing project/provider collectors and native engine/updater/pane-count projections. Receipt-owner data and terminal content are explicitly omitted | Planned | Packaged evidence must identify its exact source/artifact under #474/#476; no released-artifact or broader support claim follows from source tests. `v0.0.1` contains no support bundle |
| Automatic update | Supported only when release acceptance proves the configured path | Planned distribution-specific behavior | Update claims must identify source, version, integrity, rollback, and failure behavior |
| Team collaboration | Planned | Planned | Not a first-release claim |
| Marketplace/plugin ecosystem | Planned | Planned | Must wait for stable capability, identity, and compatibility contracts |

## Optional integration contract

Psyche Build remains usable for ordinary projects, terminals, worktrees, file
browsing, rituals, merge/PR workflows, settings, and cleanup when optional
providers are absent.

An optional provider must:

- register a typed, bounded capability or session interface;
- prove canonical project scope and resource ownership;
- expose exact lifecycle and compatibility state;
- fail closed when unavailable or incompatible;
- avoid whole-desktop, coordinate, raw-shell, or unscoped tmux fallback;
- route consequential effects through the authoritative policy, approval,
  receipt, idempotency, revocation, and recovery path;
- avoid owning durable Psyche Build identity.

## iOS companion contract

The planned first internal iOS delivery is a companion, not an independent
authority. After #200's distribution and physical-device gates pass, it may
discover or select a host, authenticate, restore an authoritative workspace,
observe bounded state, and invoke explicitly supported mobile commands.

Until then, source, simulator, and UI-test behavior are development evidence,
not a live TestFlight availability claim.

Current source implements a Now-first mobile information architecture: compact
width uses tabs ordered Now, Projects, Settings; regular width uses a sidebar in
the same order with project rows under Projects. Now is a cross-project inbox
derived from the last accepted workspace snapshot. Restored or disconnected
state remains visible only as last-known/stale state until readiness accepts a
fresh host snapshot.

The mobile bridge contract is v2/v3. v3 adds `control` and
`workspaceChanged` envelopes to the legacy v2 message set, but it remains a
Psyche Build bridge adapter rather than a claim of Psyche protocol conformance.
Exact source limits include a 1 MiB LAN frame cap, 256 KiB host pane-output
buffer, four v3 terminal streams per bridge connection, two attached iOS
terminal sessions, 64 KiB retained iOS output per pane, 15-second mobile
control request timeout, 256 KiB encoded workspace-cache file cap, 24 drafts
per cached state, 4,096-character drafts, 128 remembered pane-spawn idempotency
keys per paired device for at most 64 devices, 64 pending remote action sessions with five-minute TTL, 200,000-byte file
previews, and 50 published rituals per project.

Demo-only roots and controls — including `DemoStore`, fixture roots,
`-uiFixture`, `FixtureControlRequests`, `FixtureTerminalClient`, and
fixture-only debug controls — are simulator/test scaffolding and do not change
the production support state.

The companion must not:

- present a newly loaded workspace as live when readiness failed;
- infer success from a local UI transition without an authoritative host
  result;
- expose a control whose production executor or publication path is not wired;
- turn a caller-supplied task, project, pane, or session identifier into proof
  of authority;
- treat Bonjour as sufficient for durable remote connectivity;
- silently re-pair or create a replacement identity after revocation.

The complete iOS delivery and continuity gate is
[#200](https://github.com/OpenCoven/psyche-build/issues/200).

## Identity and persistence invariants

Current implementation identifiers may be used as adapters, but durable user
work must not be defined solely by:

- a tracker issue or Project item ID;
- a tmux pane or session ID;
- a process ID;
- a filesystem path;
- a branch or worktree name;
- a provider-specific session ID;
- a device address or transport endpoint;
- a UI component or navigation selection.

The future protocol-owned identity and Threads execution contract is tracked in
[#201](https://github.com/OpenCoven/psyche-build/issues/201). That outcome is
not a claim that the complete model has already shipped.

## Release-claim rules

A public claim may move from planned to supported only when:

1. the exact artifact or source commit is immutable and identified;
2. the intended distribution path succeeds from a clean environment;
3. the primary user path and representative failure paths are observed;
4. security and scope boundaries remain intact;
5. recovery ownership and known limitations are documented;
6. retained evidence is linked from the owning GitHub issue.

Documentation, source presence, compile success, simulator success, test count,
or a generated artifact alone is insufficient.

## Current known limitations

- **Initial prompts are visible in the process list for eight agents.** For
  `claude`, `opencode`, `codex`, `gemini`, `qwen`, `pi`, `cursor`, and
  `copilot`, the initial prompt is part of the agent's command line while the
  agent runs, and any process of the same macOS user can read it. Do not put a
  secret in an initial prompt for these agents. The per-agent record and the
  owner's decision to ship the macOS public beta with it are in
  [Agent prompt transport](./AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta)
  ([#523](https://github.com/OpenCoven/psyche-build/issues/523)).
- **The macOS app does not check for updates.** The app is built with no update
  signing key, so it makes no update request, shows no update notice, and hides
  the **Check for updates** setting. You will not be told when a newer release
  exists. To update, run `brew upgrade --cask psyche-build`, or download the new
  DMG from the [releases page](https://github.com/OpenCoven/psyche-build/releases)
  and check it against that release's `SHA256SUMS`. How the check behaves once a
  key exists is in [Release](./RELEASE.md#desktop-update-check); activating it is
  [#477](https://github.com/OpenCoven/psyche-build/issues/477).
- **Creating a support bundle from Settings requires Node.js.** The source action needs the supported Node.js prerequisite and shows visible guidance when it is unavailable. Raw terminal content and authoritative receipt data are explicitly omitted; snapshots remain unverified. The CLI remains available from a source checkout with its own documented omissions. See [Support bundle v1](./SUPPORT-BUNDLE-V1.md#application-settings-action) and [#476](https://github.com/OpenCoven/psyche-build/issues/476) for the contract and exact-source packaged evidence. This source capability does not change what previously released artifacts contain.
- **Cloning a private repository needs GitHub sign-in.** Add project clones
  with Git's own credentials on the Mac; without them a private repository
  cannot be copied ([#674](https://github.com/OpenCoven/psyche-build/pull/674)).
- **A quit during a clone can leave a staging folder.** If the app quits while
  cloning, a hidden `.psyche-clone-` folder can stay in the projects location.
  You can delete it ([#674](https://github.com/OpenCoven/psyche-build/pull/674)).
- **The browser pane does not handle downloads.** Pop-up sign-in windows that
  message the page that opened them may not work
  ([#674](https://github.com/OpenCoven/psyche-build/pull/674)).
- **Shell suggestions list only files inside the project**
  ([#674](https://github.com/OpenCoven/psyche-build/pull/674)).
- **An agent CLI outside the known list shows as a plain shell**
  ([#674](https://github.com/OpenCoven/psyche-build/pull/674)).
- **Three items from the security review of the pairing bridge and the local
  daemon stay open,** all in the terminal cockpit run from a source checkout.
  The local daemon's token cannot be rotated or revoked yet. Paired devices'
  tokens are stored as issued, not as one-way verifiers. Revoking a device
  while it is connecting can leave that one connection open until it
  disconnects ([#506](https://github.com/OpenCoven/psyche-build/issues/506)).
- **Four Rust libraries keep published advisories.** curve25519-dalek's
  applies only to builds made with a nightly compiler for AVX-512, and release
  builds use stable Rust. bit-vec and block-buffer have low-severity advisories
  that no compatible release fixes yet. icu_normalizer's low-severity fix waits
  for a larger update of its library family, and no locked library calls the
  affected functions ([#702](https://github.com/OpenCoven/psyche-build/pull/702)).
- **Three major dependency updates wait for a later release:** p-queue 10 for
  the source-checkout CLI
  ([#659](https://github.com/OpenCoven/psyche-build/pull/659)), and windows 0.62
  ([#653](https://github.com/OpenCoven/psyche-build/pull/653)) and webview2-com
  0.39 ([#487](https://github.com/OpenCoven/psyche-build/pull/487)), which build
  only for Windows. No open alert involves them.

## Current known deferrals

The following were not prerequisites for `v0.0.1` and remain post-release work
unless they expose a shared defect in the supported macOS path:

- internal, public, or external iOS distribution and mobile feature completion;
- remote/off-LAN companion transport;
- graphics diagnostics in #190 unless release acceptance proves them required;
- cloud terminals or hosted orchestration;
- team collaboration;
- marketplace/plugin behavior;
- complete Threads and AgentFS convergence.

The broad desktop decomposition program in #197 is retired as not planned,
not retained as a future rollout commitment. Delivered modules stay in place;
further extraction must serve a named defect or operational requirement and
preserve compatibility, work preservation, and recovery guarantees.

Community-health readiness (#198/#244) is delivered, as recorded in the
[roadmap](./ROADMAP.md#delivered-since-2026-08-28), rather than a current deferral.

## Changing this contract

Any pull request that changes a support status must update this file, the
canonical [roadmap](./ROADMAP.md), and the owning issue. The pull request must
identify the executable evidence that justifies the change or explicitly mark
the new state as planned/internal/compile-only rather than supported.
