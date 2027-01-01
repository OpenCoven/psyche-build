# Testing Psyche Build

Start at the repository root. Follow the [prerequisites and bootstrap](../CONTRIBUTING.md#public-contributor-loop), then pick the smallest suite that observes the behavior. The [repository map](../docs/REPOSITORY-MAP.md#change-routing) traces each operation back to its owner.

| What to observe | Focused command |
| --- | --- |
| Action result and callback chain | `pnpm exec vitest run __tests__/actions/viewAction.test.ts __tests__/actions/mergeAction.test.ts` |
| Input, mouse and project selection | `pnpm exec vitest run useInputHandling. sidebarMouse` |
| Desktop model and restore ordering | `pnpm exec vitest run tauriSidebarModel tauriWorktreeRefreshOrder` |
| [Antigravity terminal checks](terminalProviders/agy/README.md) | `pnpm exec vitest run __tests__/terminalProviders/agy` for the planner. Run the linked WebKit scenarios separately. |
| Pane creation and cleanup with disposable repositories | `pnpm exec vitest run transactionalPaneCreation worktreeCleanupService` |
| Guarded action and daemon adapter | `pnpm exec vitest run controlRuntime daemon/controlHandlers` |
| Shared editor fixtures | `pnpm exec vitest run vimFixturesV1Conformance` |
| Support bundle collection and storage | `pnpm exec vitest run supportBundle` |
| Repository rules and contributor links | `pnpm exec vitest run agentRepositoryContract repositoryMapContract` |
| Release workflow contracts, without publishing | `pnpm exec vitest run releaseCandidateWorkflow releaseWorkflow` |

Larger suites keep the feature name on the directory. For example, `pnpm exec vitest run tauriPhysicalPanes/` exercises the full family and `pnpm exec vitest run tauriPhysicalPanes/focus.test.ts` isolates focus scenarios.

A name fragment selects matching file paths. Check the list with `pnpm exec vitest list --filesOnly` when moving a suite. Use `pnpm exec vitest run path/to/file.test.ts -t 'scenario'` to narrow a failure and rerun the whole owning suite before handoff. Check references in scripts, workflows and docs when renaming files.

## What runs where

- `pnpm test` runs the [Vitest suite](../vitest.config.ts) with up to four thread workers. Some integration suites use real Git and subprocesses. Run `pnpm typecheck` separately for test and production types.
- `pnpm smoke` builds the source and runs the [dedicated smoke configuration](../vitest.smoke.config.ts) with tmux. The ordinary suite excludes the smoke file even when named explicitly. `pnpm smoke:pack` exercises the packaged archive and its installation.
- `cargo test --manifest-path native/desktop/psyche-build-tauri/src-tauri/Cargo.toml --locked` exercises native Rust with the platform build prerequisites installed. A mocked Tauri invocation only proves the renderer side. Verify packaged behavior using [release acceptance](../docs/RELEASE-ACCEPTANCE.md).
- On the [pinned iOS host](../native/ios/README.md), use `PSYCHE_AGENT_CHECK_IOS=1 bash scripts/agent-check full` for generated project parity and simulator checks. Device and distribution acceptance remain separate.
- Follow [generated-source ownership](../docs/REPOSITORY-MAP.md#generated-source-boundaries) after editing generator inputs. Inspect the generated diff and repeat the generator to verify stability. Run `bash scripts/agent-check full` from the clean candidate.

## Isolation and fixtures

[Global setup](setup/sandboxHome.global.ts) gives the run a disposable home and XDG directories before modules resolve user paths. [Worker setup](setup/sandboxHome.worker.ts) restores and checks the home before each file. Tests in a run can still collide on fixed filenames. Create a private temporary directory per scenario, release resources in teardown and restore changed environment variables, mocks and timers. Never target an existing user session.

Keep one-off data beside the scenario. Share domain builders in [fixtures](fixtures/) and small utilities in [helpers](helpers/). Use [versioned protocol fixtures](../protocol-fixtures/README.md) for cross-client contracts. Avoid copying fixture data into several clients.

## Writing a useful regression test

Exercise the exported production behavior with a controlled boundary for I/O. For races, hold the first request open, resolve the second, then release the first and assert both the visible state and the absence of stale effects. Prefer controlled promises or the [manual scheduler](helpers/manualScheduler.ts) to wall-clock sleeps. Cover rejection, cancellation and cleanup alongside success.

Keep source assertions for properties that matter in the shipped wiring, such as command registration or generated provenance. Document what the check protects. Test calculations through imports so a local rename or formatting change leaves behavior tests intact.

### Action callbacks

Use [pane builders](fixtures/mockPanes.ts), [mock contexts](fixtures/mockContext.ts) and [result assertions](helpers/actionAssertions.ts) together. The [view test](actions/viewAction.test.ts) mocks tmux and distinguishes the pane target from the returned product ID.

```typescript
const pane = createMockPane({ id: 'psyche-1', slug: 'test-pane', paneId: '%42' });
const context = createMockContext([pane]);
vi.mocked(execSync).mockReturnValue(Buffer.from(''));
expectNavigation(await viewPane(pane, context), 'psyche-1');
```

For [merge](actions/mergeAction.test.ts) or [close](actions/closeAction.test.ts), await each confirmation, choice or input callback and inspect the next result. Force a dependency failure and verify cleanup, including any paused watcher. Reset shared mocks between cases.
