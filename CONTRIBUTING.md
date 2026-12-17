# Contributing to Psyche Build

Psyche Build is OpenCoven's local-first coding cockpit. Contributions should be small enough to understand, explicit about authority and compatibility, reproducible from a clean checkout, and honest about what their evidence proves.

Start with [AGENTS.md](AGENTS.md) and the [repository map](docs/REPOSITORY-MAP.md). Those documents route work to the current architecture, support, security, release, and Psyche-compatibility authorities.

## Public contributor loop

### 1. Prerequisites

The repository derives its exact package-manager contract from `package.json`. You need:

- Node.js satisfying `package.json#engines.node`;
- the exact pnpm version in `package.json#packageManager` (install Corepack if your Node distribution omits it, then run `corepack enable && corepack prepare "$(node -p "require('./package.json').packageManager")" --activate`);
- Git 2.20 or newer;
- tmux 3.0+ — required by bootstrap itself, not only by the smoke path: `scripts/agent-bootstrap` exits before installing dependencies if `tmux` is absent;
- Rust/Cargo for the full desktop gate;
- macOS with the pinned Xcode/XcodeGen toolchain only when validating the iOS surface.

Do not rely on maintainer-global configuration, credentials, private repositories, or ambient tokens for ordinary bootstrap and validation.

### 2. Bootstrap from a clean checkout

Use the repository-owned interface rather than reconstructing toolchain commands from CI:

```bash
bash ./scripts/agent-bootstrap
```

Bootstrap installs the locked dependency graph and must leave repository state unchanged. If it cannot satisfy the pinned environment without mutating the checkout, it fails instead of silently repairing source state.

The product workspace uses the root `pnpm-lock.yaml`. The documentation application is a separate workspace with `docs/pnpm-lock.yaml` as its sole lockfile, the same pinned pnpm, and the same release-age and dependency-script policy. Bootstrap installs both graphs with frozen lockfiles; the docs install also disables lifecycle scripts, matching its hosted build. For docs-only work, run `pnpm --dir docs install --frozen-lockfile --ignore-scripts` before `pnpm --dir docs build`. Update docs dependencies and their lockfile together from `docs/`; root dependency updates must not add a docs importer to the root lockfile.

### Working in a second worktree

One branch per outcome usually means a second `git worktree`. Three things
differ from the main checkout:

- **Put it under `.worktrees/` or `.claude/worktrees/`.** Both are ignored by
  Git and excluded in `vitest.config.ts`, so the main checkout's test run does
  not pick up the copy's tests.
- **Bootstrap it.** A worktree has no `node_modules`, and the gate needs the product workspace dependencies (`frontend/`, `native/desktop/psyche-build-tauri/`, `packages/vim-core/`) plus the standalone docs dependencies. Run `bash ./scripts/agent-bootstrap` there to install both locked graphs.
- **Preserve project identity.** Lease requests accept canonical project roots longer than 128 UTF-8 bytes when the target exactly matches the owner's root. Caller-controlled identifiers retain their display limits, and grants remain scoped to that exact project. The orchestration revocation and expiry regressions exercise real long project directories ([#565](https://github.com/OpenCoven/psyche-build/issues/565)).

Run one full gate at a time on a machine. Two concurrent runs compete for the
processor and time-sensitive tests can fail for that reason alone.

### 3. Choose the smallest owning surface

Before editing, identify the canonical owner in `docs/REPOSITORY-MAP.md` and the relevant scoped authority document. In particular:

- product/UI/process state is not durable Psyche identity;
- guarded actions must preserve capability, approval, receipt, revocation, idempotency, persistence, and recovery boundaries;
- GitHub Issues and the Psyche Build Project are the only planning store (see [Tracking work](docs/TRACKER.md));
- generated source must be changed through its named generator;
- support and release claims require the evidence named by `docs/SUPPORT-MATRIX.md` and `docs/RELEASE-ACCEPTANCE.md`.

Tracker work needs no credentials beyond your own GitHub account.

### 4. Run focused proof while iterating

Run the smallest relevant test or build for the surface you changed. Examples include:

```bash
pnpm vitest --run __tests__/agentRepositoryContract.test.ts
pnpm vitest --run __tests__/repositoryMapContract.test.ts
pnpm typecheck
cargo check --manifest-path native/desktop/psyche-build-tauri/src-tauri/Cargo.toml --locked
```

For generated surfaces, use the canonical generator/check rather than hand-editing output:

```bash
pnpm generate:hooks-docs
pnpm --dir native/desktop/psyche-build-tauri build:web
pnpm ios:project:generate
pnpm ios:project:check
pnpm build
```

The iOS project check is meaningful only on the compatible macOS/Xcode host described in `AGENTS.md`; an unrun platform gate is **not** a pass.

### 5. Run the repository handoff gate

For a bounded TypeScript or repository-contract iteration, run the fast gate after bootstrap completes. It runs TypeScript checks and the agent repository contract.

```bash
bash ./scripts/agent-check fast
```

For documentation changes, also run the repository map and relative-link contract shown above. For changes to the published docs site, run `pnpm --dir docs build` after the locked docs install.

Before handing off a change that affects runtime behavior, architecture, generated desktop output, packaging, persistence, authority, recovery, or another high-risk surface, run:

```bash
bash ./scripts/agent-check full
```

The full gate covers the unit/contract suite, docs checks/build, typecheck, source smoke, packaged-artifact smoke, deterministic desktop web generation, Rust formatting/tests/checks, and exact worktree cleanliness. iOS remains an explicit opt-in platform gate; physical-device, signing, TestFlight, and distribution evidence are governed separately by release acceptance.

## Tracking work

All planning lives in GitHub Issues and the [Psyche Build Project](https://github.com/orgs/OpenCoven/projects/11). [Tracking work](docs/TRACKER.md) defines the issue hierarchy, Project fields, issue forms, and closure rules. Maintainers triage the Project’s **Triage** view weekly.

Contributors use the [issue chooser](https://github.com/OpenCoven/psyche-build/issues/new/choose) for public reports and proposals. [Support](SUPPORT.md#choose-the-right-route) explains which form to use. Suspected vulnerabilities follow the [private reporting route](SECURITY.md#report-a-vulnerability-privately).

Beads was retired as the planning store on 2026-10-01 under #473. Do not run
`bd` against this repository; its archive is described in
[the retirement record](docs/working-records/beads-retirement-2026-10.md).

## Pull-request scope

Use one branch/worktree for one reviewable outcome. A PR should have one primary behavior or contract change and a rollback story that remains understandable without reading unrelated work.

As a **split heuristic**, prefer keeping a PR below approximately **800 non-generated changed lines**. This is not a mechanical limit: generated artifacts, fixtures, migrations, or a tightly coupled mechanical move may legitimately exceed it. When substantially exceeding the heuristic, explain in the PR why splitting would make the change less safe, less testable, or break an atomic compatibility boundary.

Do not combine broad visual redesign, architecture extraction, schema migration, and behavior changes merely because they touch the same large entry point. The broad decomposition program in #197 is retired as not planned. Extract only what a named defect fix or operational requirement needs, preserving existing contracts and rollback.

## Roadmap control

The [standing register](docs/ROADMAP.md#standing-roadmap-control), delivered
through #195, owns weekly and event-driven reconciliation. This protected PR
procedure implements that existing policy. @BunsDev remains accountable for
portfolio decisions; the PR author prepares the evidence and the reviewer checks
the transition. Do not keep an umbrella issue open solely to duplicate maintenance.

Every product or maintenance PR names one owning outcome, owner, train, and
acceptance gate. A focused maintenance result may be described in the PR without
creating a duplicate issue; an existing unresolved public outcome retains its
owning issue. The active macOS rollout is the public beta (#553), then
release-candidate acceptance (#474) toward `v0.1.0`; the observed recovery
gaps (#475) are closed at source. iOS and future
architecture/input expansion are not prerequisites.

For any change to scope, priority, dependency, support, or closure:

1. Update `docs/ROADMAP.md` and `docs/POST-RELEASE-EXECUTION.md` in the same PR.
   Update support/release contracts only if their claims actually change.
2. Record the owning issue's acceptance evidence and remaining gaps. Classify
   dated records through `docs/superpowers/README.md`; they default to reference,
   including newly added records, and cannot become an implicit backlog.
3. Set the affected Project fields and sub-issue links in the same
   transition. An outcome closes only by hand with an evidence comment, and a
   PR references it with `Refs #N`, never a closing keyword.
4. Obtain independent review appropriate to risk and terminal exact-head
   required checks. Merge through the ordinary protected PR path.
5. Reconcile authorized unmanaged issue/milestone state after merge, linking
   the immutable change and evidence. A not planned retirement is a scope
   decision, not proof that the work was implemented. Keep unresolved safety,
   data-preservation, and operator-acceptance gates open.

The Project's Triage, Blocked, and Needs-evidence views support the register's
weekly and event-driven reconciliation; they do not replace its owner obligation.
A new concrete regression gets a focused issue, not a replacement perpetual
control issue. Rollback of a scope decision uses a reviewed PR and explicit
reopening/reprioritization, never a support claim inferred from tracker state.

## When a design record is required

A maintainer may require a focused design/ADR **before implementation** when a change:

- creates or changes a public/protocol schema or persisted format;
- changes identity, capability, lease, approval, receipt, revocation, or recovery semantics;
- changes cross-repository canonical ownership;
- changes a release/security boundary or migration strategy;
- introduces a new external side effect, credential, network trust, or authority path;
- cannot be safely explained within the normal PR scope heuristic.

The design requirement exists to protect compatibility and authority boundaries, not to make small local changes bureaucratic.

## PR evidence packet

Every substantive PR should make the following inspectable in its description:

- **Objective and acceptance criteria** — what becomes true when merged.
- **Non-goals** — adjacent behavior deliberately not changed.
- **Files/surfaces intentionally touched** — especially generated or R3/R4 surfaces.
- **Canonical contracts consulted** — architecture, support, security, protocol, or release authority.
- **Focused verification** — exact commands and outcomes.
- **Full-gate status** — run, not applicable with reason, or blocked with explicit evidence.
- **Authority/security impact** — whether capability, approval, data, credentials, network, or external effects change.
- **Migration and rollback** — when persisted/public behavior changes.
- **Generated artifacts and provenance** — generator command and parity result.
- **Cross-repository canaries** — when a producer/consumer contract changes.
- **Remaining uncertainty** — anything not proven by the supplied evidence.

Use [`.github/pull_request_template.md`](.github/pull_request_template.md) as the executable checklist.

## Merge gate

A change is not merge-ready merely because its local tests pass. Before merge:

- required exact-head GitHub checks must succeed;
- unresolved current review threads/findings must be resolved or explicitly superseded by new evidence;
- generated outputs must match canonical inputs;
- required support/security/release evidence must be present for any claim being made;
- no protected data may appear in the PR, logs, fixtures, screenshots, or issue discussion.

Colleague availability is not an implementation dependency when repository policy allows an authorized owner path, but bypassing a person must never be treated as bypassing required checks or evidence.

## Evidence is claim-scoped

Test counts, source presence, successful hosted compilation, simulator success, documentation, or a merged PR do **not** by themselves prove a production user path, physical-device support, release availability, persistence safety, or protocol conformance.

Use:

- `docs/SUPPORT-MATRIX.md` for what may be claimed as supported;
- `docs/RELEASE-ACCEPTANCE.md` for immutable publication/user-path proof;
- `docs/TRACKER.md` for issues, sub-issues, Project fields, and closure rules;
- `docs/PSYCHE-COMPATIBILITY-MAP.md` for the current Build/Psyche boundary;
- `docs/CONTRIBUTOR-SAFETY.md` for public-data and generated-source rules.

## Security and support

Do not publish tokens, passwords, private keys, signing material, raw private prompts, unrestricted terminal history, private repository contents, private service URLs, or unredacted personal paths.

- Security vulnerabilities: follow [SECURITY.md](SECURITY.md) and use GitHub's private vulnerability-reporting route.
- Ordinary support: follow [SUPPORT.md](SUPPORT.md).
- Product status and active priorities: use [docs/ROADMAP.md](docs/ROADMAP.md).
- Community surfaces and the GitHub community-health measurement: use [docs/COMMUNITY-HEALTH.md](docs/COMMUNITY-HEALTH.md).
- Historical design context: use [`docs/superpowers/README.md`](docs/superpowers/README.md); dated records are not an executable backlog.

## Choosing a macOS build path

| Purpose | Source and result | Verification |
| --- | --- | --- |
| Iterate locally | [Dev channel](scripts/build-macos-app.mjs) snapshots the working tree and checks for changes during the build. | `pnpm exec vitest run macosBuildChannels/snapshot` |
| Install a tested ref locally | [Stable channel](scripts/build-macos-app.mjs) uses a detached commit, validates the bundle and runs startup smoke before replacement. | `pnpm exec vitest run macosBuildChannels/build` |
| Qualify a candidate | [Candidate workflow](.github/workflows/release-candidate.yml) checks a commit on main and requires the release tag to remain absent. It produces candidate artifacts for [operator observations](docs/BETA-ACCEPTANCE.md). | `pnpm exec vitest run releaseCandidateWorkflow betaAcceptanceManifest` |
| Publish a release | [Release workflow](.github/workflows/release.yml) verifies a signed tag and builds both macOS architectures. An explicit desktop-only dispatch skips the iOS path. Publication precedes the Homebrew PR. | `pnpm exec vitest run releaseWorkflow releaseDocs` |

The last column runs local tests. To inspect an actual candidate, compare its source, checksums and provenance with the acceptance record. The beta validator checks consistency of those inputs. The [older operator validator](docs/OPERATOR-ACCEPTANCE-SLICE.md) remains tied to the published v0.0.1 artifacts.

## Local macOS app channels

Build a protected daily-use app from an explicit tested Git ref:

```bash
pnpm app:stable -- <git-ref>
```

The stable command builds the resolved commit in a temporary detached worktree,
runs the full desktop verification gate, smoke-launches the candidate with
temporary local data, and transactionally replaces
`~/Applications/Psyche Build.app` only after every check passes.

Build the current checkout as a separate experimental app:

```bash
pnpm app:dev
```

This fast path accepts a dirty checkout, skips the stable-only full gate and
startup smoke, and replaces only `~/Applications/Psyche Build Dev.app`.
The stable app uses bundle identifier `dev.opencoven.psyche`; the dev app uses
`dev.opencoven.psyche.dev`, keeping preferences, WebView data, caches, and
restored state isolated between channels. Neither command automatically opens
the installed app.

Local commands do not create a signed or notarized public release. These
commands produce local application bundles only; use `docs/RELEASE.md` for the
publication workflow.
