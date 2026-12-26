# Psyche Build repository map

This is the contributor-facing map of the current repository. It answers two questions before a change begins: **where does this behavior live?** and **which authority and verification contract owns it?**

Start with [`../AGENTS.md`](../AGENTS.md) for repository-wide agent rules and [`../CONTRIBUTING.md`](../CONTRIBUTING.md) for the development workflow. This map does not replace the owning architecture documents; it routes contributors to them.

## Authority boundary

Psyche Build is the coding cockpit and product client. Its local project, pane, terminal, tmux, worktree, branch, provider-session, UI, and GitHub identifiers are references, not durable OpenCoven protocol identity.

- [`src/control/`](../src/control/) is the current in-repository control authority for guarded product actions. See [Control-plane architecture](CONTROL-PLANE.md) and [Agent surface control](AGENT-SURFACE-CONTROL.md).
- [`src/daemon/`](../src/daemon/) adapts product requests to daemon/runtime effects. The daemon effect boundary must not be bypassed from UI or transport code. See [Control-plane architecture](CONTROL-PLANE.md) and [Bridge security](BRIDGE-SECURITY.md).
- `OpenCoven/psyche` is the target canonical protocol owner for durable task/lane/execution/lease/approval/receipt/recovery semantics. Psyche Build does not claim that conformance until a released profile is pinned and canaried. See [Psyche compatibility map](PSYCHE-COMPATIBILITY-MAP.md).
- GitHub Issues and the Psyche Build Project own planning/public outcome state only. They are never runtime task, lane, action, receipt, or familiar identity. See [Tracking work](TRACKER.md).

## Top-level map

| Path | Primary responsibility | Read before changing | Typical verification |
| --- | --- | --- | --- |
| `src/` | Node/TypeScript CLI, TUI/product composition, control client, daemon adapters, panes, integrations, hooks, services | `AGENTS.md`, [`CONTROL-PLANE.md`](CONTROL-PLANE.md), owning tests | focused Vitest, `pnpm typecheck`, `pnpm test` |
| `src/control/` | leases, approvals, policy, journaling, idempotency, guarded actions, recovery-facing control contracts | [`CONTROL-PLANE.md`](CONTROL-PLANE.md), [`AGENT-SURFACE-CONTROL.md`](AGENT-SURFACE-CONTROL.md), [`PSYCHE-COMPATIBILITY-MAP.md`](PSYCHE-COMPATIBILITY-MAP.md) | focused control tests + full TypeScript gate; treat as R3 |
| `src/daemon/` | daemon transport/adaptation and the concrete mutation-effect boundary | [`CONTROL-PLANE.md`](CONTROL-PLANE.md), [`BRIDGE-SECURITY.md`](BRIDGE-SECURITY.md) | daemon/control-adapter tests + typecheck; treat mutation paths as R3 |
| `src/services/bridge/` | bridge/session transport and security-sensitive integration surfaces | [`BRIDGE-SECURITY.md`](BRIDGE-SECURITY.md) | focused bridge/security tests; treat as R3 |
| `native/desktop/` | desktop application surfaces, including the Tauri desktop implementation | [`SUPPORT-MATRIX.md`](SUPPORT-MATRIX.md), [`RELEASE-ACCEPTANCE.md`](RELEASE-ACCEPTANCE.md) | owning web/Rust/Tauri checks; release-sensitive paths are R4 |
| `native/ios/` | internal iOS companion source and generated Xcode project | [`SUPPORT-MATRIX.md`](SUPPORT-MATRIX.md), [`RELEASE-ACCEPTANCE.md`](RELEASE-ACCEPTANCE.md) | `pnpm ios:project:check` plus owning Core/app/UI checks on a compatible macOS host; R4 |
| `native/macos/` | macOS-native support code outside the desktop Tauri tree | owning source/tests and support contract | owning native checks; do not infer release acceptance from compile success |
| `protocol-fixtures/` | checked-in protocol fixtures used by product compatibility tests | [`PSYCHE-COMPATIBILITY-MAP.md`](PSYCHE-COMPATIBILITY-MAP.md), generator source | `pnpm fixtures:generate` and no generated drift; R3/R4 when compatibility changes |
| `scripts/` | repository automation: agent bootstrap and check gates, builds, release tooling, generators and validators | script-specific docs, `AGENTS.md` | focused script tests plus the owning end-to-end/dry-run contract |
| `script/` | one file, `build_and_run.sh`: the local build-and-open helper that `.codex/environments/environment.toml` runs for the desktop app. It is not `scripts/`; new automation belongs there | the script itself | run it; it is not part of any gate |
| `psyche` | the package's `bin` launcher: it imports `dist/index.js` and nothing else | `package.json` `bin` | `pnpm build`, then `pnpm smoke:pack` |
| `release/` | release data read by the release workflow and its tests: `rollback-floor.json` and `update-manifest-keys.json` | `RELEASE.md` | `__tests__/releaseWorkflow.test.ts`, `__tests__/updateManifest.test.ts`; R4 |
| `packages/vim-core/` | the shared Vim engine, workspace package `@opencoven/psyche-vim-core`, used by the CLI and the desktop web layer | package source and tests | `pnpm typecheck` (runs the package's own first) |
| `frontend/` | the Vue pages (`dashboard`, `terminal`) that `pnpm build:frontend` builds into `dist/` | `frontend/vite.config.ts` | `pnpm build` |
| `.github/` | CI, release workflows, issue/PR intake and issue forms, CODEOWNERS | `SECURITY.md`, `CONTRIBUTOR-SAFETY.md`, `RELEASE.md` | syntax/contract tests and live settings evidence where applicable; R4 |
| `docs/` | current product, architecture, support, release and contributor contracts plus the public docs application | `docs/README.md` authority order | `pnpm docs:focus:check`, `pnpm --dir docs build` |
| `docs/superpowers/`, `docs/working-records/` | dated design, plan and working records. History, not backlog and not proof that behavior shipped; do not read them to learn current behavior | `docs/superpowers/README.md` | none; a record is not edited to match later changes |
| `__tests__/` | repository behavior, contract, security, workflow and regression evidence | `__tests__/README.md` | run the narrowest owning test first, then the repository gate |
| `agent/` | machine-readable repository/agent contract | `AGENTS.md` | `__tests__/agentRepositoryContract.test.ts` plus agent fast/full checks |

## `src/` orientation

The TypeScript tree is intentionally split by responsibility rather than by one global application layer. The current tree includes:

- `actions/` — product actions and action composition;
- `adapters/` — integration/adaptation boundaries;
- `components/`, `layout/`, `panes/` — TUI/product presentation and pane composition;
- `control/` — guarded authority, policy, leases, approvals, journaling and related control contracts;
- `daemon/` — daemon-facing transport and concrete mutation adaptation;
- `github/` — GitHub-facing product integration;
- `hooks/` — React hooks for TUI state, input and effects;
- `mcp/` — MCP-facing integration code;
- `orchestration/` — current product-local orchestration/composition; do not promote its local identifiers to canonical Psyche identity;
- `services/` — service/integration implementation, including security-sensitive bridge surfaces;
- `utils/` and other support modules — shared product utilities and generated outputs where documented.

Large composition files such as `src/index.ts` and `src/PsycheApp.tsx` are entry/composition surfaces, not permission to put every new behavior there. Prefer the owning module and preserve the authority boundary.

## Change routing

Use the smallest row that owns the consequence:

| If the change affects… | Start in… | Required boundary check |
| --- | --- | --- |
| TUI rendering, navigation, pane presentation | `src/components/`, `src/layout/`, `src/panes/` | UI state must not imply authority or durable identity |
| pane/process mutations or guarded actions | `src/control/` + `src/daemon/` | every mutation still crosses the canonical control authority/effect boundary |
| capability scope, approval, receipt, idempotency, revocation, recovery | `src/control/` | preserve exact actor/task/target/revision/digest binding and fail-closed behavior |
| bridge/session connectivity | `src/services/bridge/` and daemon adapters | preserve authentication, project scope, transport and reconnect failure boundaries |
| Psyche protocol adoption | adapter seam identified by [`PSYCHE-COMPATIBILITY-MAP.md`](PSYCHE-COMPATIBILITY-MAP.md) | no guessed wire contract, floating dependency, or local identity substitution |
| GitHub tracker state | GitHub Issues and the Psyche Build Project, per `TRACKER.md` | outcomes close by hand with evidence; tracker identity is never runtime identity |
| macOS release/signing/notarization | release workflows/scripts + desktop native surface | exact source/artifact evidence and protected credential path; R4 |
| iOS project/application behavior | `native/ios/` | generated project provenance plus platform-specific acceptance; R4 |
| public support/status claims | `docs/SUPPORT-MATRIX.md`, owning issue | distinguish source/build evidence from distributed/accepted support |

### Follow a user action

The desktop [page](../native/desktop/psyche-build-tauri/web/index.html) loads generated bundles before the standalone [shell](../native/desktop/psyche-build-tauri/web/main.js). Edit the source imported by each feature entry. Follow an `invoke` name through [Rust registration](../native/desktop/psyche-build-tauri/src-tauri/src/app.rs) to the owning module. The [Vue pages](../frontend/src/) have separate entrypoints.

Run `pnpm exec vitest run` with the file filters in the last column. The [test guide](../__tests__/README.md) explains the separate native, smoke and simulator commands.

| Operation | Trace and failure boundary | Test filters |
| --- | --- | --- |
| Restore the desktop | Shell `boot` reads saved state, reopens projects and awaits native reconciliation before placing panes. An incomplete restore protects the saved workspace. See [workspace model](../native/desktop/psyche-build-tauri/web/workspace/workspace-model.mjs) and [native storage](../native/desktop/psyche-build-tauri/src-tauri/src/native_workspace.rs). | `tauriBootCommandsOffMainThread tauriSessionPersistence` |
| Create a terminal or agent pane | [TUI input](../src/hooks/useInputHandling.ts) dispatches actions. Follow [pane creation](../src/utils/paneCreation.ts) through reservation, pane setup and launch. On desktop follow `spawnPty` into [native launch](../native/desktop/psyche-build-tauri/src-tauri/src/pty_launch.rs). Distinguish a launch failure from a failure before resources exist. | `transactionalPaneCreation tauriPhysicalPanes` |
| Reconnect sessions | [Native session discovery](../native/desktop/psyche-build-tauri/src-tauri/src/native_sessions.rs) supplies live IDs. Shell `restorePersistedSessions` reconciles saved descriptors, restores layouts and mounts terminals. A failed capture still allows client attachment. A restored row alone cannot prove attachment. | `tauriSessionPersistence tauriPtyTransport` |
| Refresh worktrees | Shell `refreshProjectWorktrees` delegates to [refresh ordering](../native/desktop/psyche-build-tauri/web/workspace/worktree-refresh.mjs), which normally awaits [Git status](../native/desktop/psyche-build-tauri/src-tauri/src/git_control.rs). Boot awaits paths only. Background flags must belong to the same refresh and an open project. | `tauriWorktreeRefreshOrder tauriGitCommandsNativeContract` |
| Interpret a key | [PsycheApp](../src/PsycheApp.tsx) supplies state to [input handling](../src/hooks/useInputHandling.ts). Check mouse consumption and [command mode](../src/hooks/inputModes.ts) before quit, busy and selection branches. | `useInputHandling. sidebarMouse` |
| Render the sidebar | [Session entry](../native/desktop/psyche-build-tauri/web/sessions/session-entry.js) exposes the [sidebar model](../native/desktop/psyche-build-tauri/web/sessions/sidebar-model.mjs). Follow `renderSessionList` for virtualization and focus, [project and branch groups](../native/desktop/psyche-build-tauri/web/sessions/session-groups.mjs) for counts, [row construction](../native/desktop/psyche-build-tauri/web/sessions/session-row.mjs) for presentation and `wireLocalRow` or `wireCovenRow` for events. Scrolling changes the visible window without changing session identity. | `tauriSidebarModel tauriCovenSessionSiderail` |
| Navigate a browser pane | Trace `createBrowserTab` and `navigateBrowserForContext` in the shell, [history and scheduling](../native/desktop/psyche-build-tauri/web/panes/browser-navigation.mjs), then [native events](../native/desktop/psyche-build-tauri/src-tauri/src/lib.rs) and [focus](../native/desktop/psyche-build-tauri/src-tauri/src/browser_focus.rs). Check which tab still owns an asynchronous reply before updating history. | `tauriBrowserLifecycle` |
| Create or remove a worktree | [Pane creation](../src/utils/paneCreation.ts) distinguishes acquired and reused resources. [Cleanup](../src/services/WorktreeCleanupService.ts) rechecks queued work and records partial removal for retry. | `worktreePaneCreationReservation worktreeCleanupService` |
| Apply a guarded action | [Daemon dispatch](../src/daemon/index.ts) delegates to [ControlRuntime](../src/control/runtime.ts). Follow validation and journaling through [effect handlers](../src/daemon/controlHandlers.ts) and back to the recorded outcome. See [control plane](CONTROL-PLANE.md) for replay. | `controlRuntime daemon/controlHandlers` |
| Build or distribute | [Local channels](../scripts/build-macos-app.mjs) build developer artifacts. Compare [candidate verification](../.github/workflows/release-candidate.yml) on a commit with [publication](../.github/workflows/release.yml) from a verified tag. Use [acceptance](RELEASE-ACCEPTANCE.md) for distribution evidence. | `macosBuildChannels releaseCandidateWorkflow releaseWorkflow` |

### Other entrypoints

| Surface | Owner | First check |
| --- | --- | --- |
| CLI and React UI | [CLI](../src/index.ts), [application](../src/PsycheApp.tsx) and [components](../src/components/) | `pnpm exec vitest run useInputHandling.` |
| Executable hooks | [Hook types](../src/utils/hooks.ts) feed the [documentation generator](../scripts/generate-hooks-docs.js) | `pnpm exec vitest run hooksDocsGeneration` |
| Vue dashboard and terminal | [Dashboard](../frontend/src/dashboard.ts), [terminal](../frontend/src/terminal.ts) and [components](../frontend/src/components/) with [terminal state and rendering](../frontend/src/terminal/) | `pnpm exec vitest run terminalLinks __tests__/frontend` then `pnpm build:frontend` |
| iOS views and connection state | [PsycheApp](../native/ios/PsycheApp/) consumes [PsycheCore](../native/ios/PsycheCore/Sources/PsycheCore/). See [native tests](../native/ios/PsycheCore/Tests/PsycheCoreTests/ConnectionManagerTests.swift). | On the pinned host, `PSYCHE_AGENT_CHECK_IOS=1 bash scripts/agent-check full` |
| Shared Vim behavior | [Editor machine](../packages/vim-core/src/editor-machine.ts) and [fixture contract](../protocol-fixtures/vim/v1/README.md) | `pnpm exec vitest run vimFixturesV1Conformance` |
| Diagnostics | [Support bundle](../src/diagnostics/supportBundle.ts) owns bounded collection and serialization | `pnpm exec vitest run supportBundle` |

## Verification ladder

Verification should grow with risk rather than defaulting every edit to the slowest possible suite.

1. **Focused proof:** run the owning test/file or generator check for the changed behavior.
2. **Type/contract proof:** run `pnpm typecheck` for TypeScript/test-contract changes.
3. **Repository proof:** run `pnpm test`; for agent-driven work, `bash scripts/agent-check fast` is the bounded handoff gate.
4. **Build/smoke proof:** use `bash scripts/agent-check full`, `pnpm build`, `pnpm smoke`, `pnpm smoke:pack`, native checks, or docs build when the touched surface requires them.
5. **Platform/live acceptance:** required for claims involving signed/notarized macOS artifacts, physical iOS devices, TestFlight, repository settings, protected environments, or production synchronization. Unit tests cannot substitute for this layer.

See [`../AGENTS.md`](../AGENTS.md) for R1–R4 review classes. Security/authority/protocol/persistence/recovery paths are R3; release, repository governance, credentials, generated-source ownership, and cross-repository identity are R4.

## Generated-source boundaries

Do not hand-edit outputs that have canonical generators:

- `src/utils/generated-agents-doc.ts` → `pnpm generate:hooks-docs`
- `native/desktop/psyche-build-tauri/web/*.bundle.js` → `pnpm --dir native/desktop/psyche-build-tauri build:web`
- `native/ios/Psyche.xcodeproj/**` and generated iOS `Info.plist` → `pnpm ios:project:generate` / `pnpm ios:project:check`
- `native/desktop/psyche-build-tauri/src-tauri/resources/support-bundle-worker.cjs` → the same `build:web` command bundles [the support worker](../src/diagnostics/supportBundleWorker.ts) for Rust embedding. Rebuild after changing its transitive inputs, including support bundle collection.
- `dist/**` → `pnpm build`

A generated diff is evidence only when its source change and regeneration command are reviewable together.

## First contribution path

For a new contributor or autonomous coding agent:

```bash
bash scripts/agent-bootstrap
bash scripts/agent-check fast
```

Then identify one owning outcome, read only the relevant architecture/support documents from the tables above, make one bounded change, run its focused test, and finish with the applicable repository gate. Use `SUPPORT.md` for routing questions and `SECURITY.md` for vulnerabilities; do not place credentials, raw prompts, private repository contents, unrestricted terminal output, or unredacted local paths in public evidence.
