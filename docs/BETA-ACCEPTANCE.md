# macOS public beta acceptance pass

**Owner:** [#555](https://github.com/OpenCoven/psyche-build/issues/555), under [#553](https://github.com/OpenCoven/psyche-build/issues/553) and [#474](https://github.com/OpenCoven/psyche-build/issues/474)

This runbook records gates G1–G4 on one packaged macOS release candidate in a manifest that `pnpm acceptance:validate:beta` accepts. It is separate from the [`v0.0.1` operator slice](./OPERATOR-ACCEPTANCE-SLICE.md), whose manifest and validator stay pinned to that published release.

A valid manifest is a well-formed record of what an operator reports. The validator checks shape and consistency; it observes nothing. Source tests, the recovery harness, and a fake-agent run are not observations of the candidate.

## Packaged observations from 22 November 2026

The Apple silicon operator manifest for `rc-4ed92de5903a` records 20 successful cases, three failures and two gaps. G1 installation and G4 upgrade and rollback succeeded. G2.4 failed during adapter discovery. G3.4 and G3.5 lost the workspace selection across restart under full or unwritable storage, while preserving the user repository. G2.7 still needs a disposable remote for the pull request flow. G3.2 still needs an interrupted Git operation initiated from the cockpit. All 25 Intel rows remain pending.

The retained manifest cross-checks against the candidate provenance and checksums. Its operator and sanitization attestations remain outstanding. Use the full replacement procedure below. Do not carry forward any of these results.

## Replacement candidate: what to observe again

The [owner’s original selection](https://github.com/OpenCoven/psyche-build/issues/553#issuecomment-7660158905) ended with #629 at `b91fb91c01ce0533307dc14c2d2c005ca0e97dc4`. That revision can save an empty workspace over the original during a failed reload. Hold that build. The owner selected #641 for the revised cut with #636, subject to qualification and independent review. The November 16 heading records the changelog update date. The owner confirmed that date for the revised notes. Use the replacement only after final checks on the new `main` commit. Match its exact SHA to the workflow provenance and start a fresh manifest. The table highlights changes affecting acceptance. The source also includes dependency, TUI, test and documentation changes.

| Pull request | Change | In the revised scope |
|---|---|---|
| #607 | Agent discovery from a Finder launch, clean native Coven launch, visible **Retry save** | Yes |
| #620 | Closing an attach client never types into its tmux session | Yes |
| #625 | A window reload reconciles project authority and re-attaches sessions | Yes |
| #636 | Protect the saved workspace after incomplete restore and cancel stale attach retries | Yes |
| #641 | Updates to env_logger, getrandom, serde, serde_json and sha2 in the desktop lockfile | Yes, subject to qualification and review |
| #621 | The sidebar lists only the Coven sessions the app launched | Yes |
| #627 | `cross-spawn` 7.1.2 in the root lockfile | Yes |
| #622 | ⌘⇧K toggles the composer; ⌘K clears the terminal | Yes (owner decision, 9 December) |
| #623 | Coven design for the shell; one Settings dialog | Yes (owner decision, 9 December) |
| #624 | Branched sidebar trees | Yes (owner decision, 9 December) |

Run all 25 Apple silicon cases in full, including fresh evidence digests for each. Intel qualification is deferred. If resumed, use a separate host manifest and run every case in full.

| Row | Apple silicon | Why |
|---|---|---|
| `G1.1`–`G1.6` | Full | Install, identity, signature, Gatekeeper and notarization belong to the new DMGs |
| `G2.1` | Full | #623 restyles the first-launch window |
| `G2.2` | Full | #623 and #624 redraw the project and session tree |
| `G2.3` | Full | #620 and #625 change how a pane attaches; #622 gives ⌘K to the terminal |
| `G2.4` | Full | Failed on `rc-4ed92de5903a`; retest the source change from #607 |
| `G2.5` | Full | #622 moves the composer shortcut; #623 adds ⌘, for Settings; #624 rebuilds the tree rows that take focus |
| `G2.6` | Full | #624 redraws the file tree and moves its selection |
| `G2.7` | Full | Not observed on `rc-4ed92de5903a` |
| `G2.8` | Full | #621 changes which sessions each project lists |
| `G2.9` | Full | #607 and #636 change workspace saving. #625 reconciles projects at start |
| `G3.1` | Full | #607 changes how installed agents are found |
| `G3.2` | Full | Not observed on `rc-4ed92de5903a` |
| `G3.3` | Full | #620, #625 and #636 change what happens to a live pane’s client |
| `G3.4`, `G3.5` | Full | Failed on `rc-4ed92de5903a`; retest the source change from #607 |
| `G3.6` | Full | Checked after each `G3` case |
| `G4.1`, `G4.2` | Full | #607 and #625 run against state written by `v0.0.2` |
| `G4.3`, `G4.4` | Full | #623 ignores the saved appearance settings and must hand them back unchanged to `v0.0.2` after rollback |

During the full pass, also record these observations.

- In `G2.3` and `G3.3`, compare shell and pane identities across view closure and restart. Check for unintended input, an extra prompt or a missing shell (#620).
- In `G2.5`, verify ⌘⇧K toggles the composer, Escape dismisses it, ⌘K clears only the focused terminal and ⌘, opens Settings. Locate **Create support bundle** and verify keyboard focus returns. In `G2.8` and `G2.9`, switch projects and restart with distinct panes. Confirm the sidebar restores the expected selection and lists only sessions the app launched.
- In `G2.9`, reload the main window and verify each live prompt returns (#625, #636). With disposable work, repeat during attach and close a reconnecting view. Watch for duplicate clients, stale errors, stray input, missing output and lost work. Record any unavailable reload gesture and distinguish it from a successful observation.
- In `G3.3`, use a disposable shell that waits for one line. Confirm the line is still pending after a reload. Enter a unique test line once and check that one response arrives. Repeat with numbered output followed by a known exit code. Check that output is complete and ordered, the exit remains visible, and a stale attach error never replaces it. If a close fails mid-attach, Retry should reconnect to the same surviving session.
- In `G2.9` and `G4.2`, save two disposable projects and record their selections. Hide the window during startup, then reopen. Repeat with one folder temporarily unavailable, a lower project limit, and a reload during bundle creation. A partial or failed restore must preserve the previous workspace, show that saving is paused and keep unavailable roots inaccessible. Wait for the bundle to finish, restore the folders and limit, then quit and reopen. Confirm both projects return. A busy project can require this extra restart.
- In `G2.9` and `G4.2`, save two disposable projects and record their selections. Hide the window during startup, then reopen. Repeat with one folder temporarily unavailable, a lower project limit, and a reload during bundle creation. A partial or failed restore must preserve the previous workspace, show that saving is paused and keep unavailable roots inaccessible. Wait for the bundle to finish, restore the folders and limit, then quit and reopen. Confirm both projects return. A busy project can require this extra restart.
- In `G2.9` and `G4.2`, save two disposable projects. Give one a live terminal and a Files pane and keep a separate live shell in the other. Quit the disposable app and back up the test workspace. Move the folder with both panes aside and put a symlink to the other folder in its place. Reopen, hide the app and quit. Check that saving paused, the saved document stayed intact, neither pane attached to the other project and its own shell remained available. Restore the original mapping and reopen. Verify the original panes and work return. Repeat with the project order reversed, then with the symlink pointing to an unsaved folder. Never accept a redirected pane as a successful restore.
- In `G2.9`, during worktree refresh and session discovery, try opening a shell, the Coven CLI and a Files pane, then opening and closing a disposable project. Use an isolated setup without live providers or billable actions. Verify the app refuses changes while restoration is pending. Check that no new session starts, no temporary pane replaces saved work and the controls work again after a successful restore. Record any timing window you cannot observe as a gap.
- For the damaged-state check in `G2.9`, quit the disposable app. Back up the disposable account’s `~/.psyche/macos-app/workspace-v3.json` outside the app and record its digest. Write only `{` to the test file, reopen, hide the window and quit. Verify that the app warns about the failed restore and that the damaged input survives unchanged or is explicitly quarantined. Restore the verified copy before restarting and check the original selections and panes. Never retain the file contents in evidence.
- On a separate disposable copy only, try **Replace saved workspace** while writes are denied. Verify that the saved layout survives and the warning stays visible. Restore writes and choose replacement deliberately. Reopen and verify only the chosen layout persists. Record any unobservable failure path as a gap.
- In `G3.4` and `G3.5`, test full storage and denied writes separately in bounded disposable storage. Check the previous state and repository survive. Look for the unsaved notice and **Retry save**, restore writes, retry and verify the new selection after restart (#607).
- Before `G4.1`, choose a nondefault theme, enable vibrancy and change opacity in `v0.0.2`. The new appearance hides these controls. Check the earlier choices return after rollback in `G4.4`. Record any silent loss as a failure.

## What you need before you start

1. **A candidate.** One run of the non-publishing [`Release candidate` workflow](./RELEASE.md#release-candidate-builds) on an exact commit of `main`, with its two DMGs, `SHA256SUMS`, and `release-candidate-provenance.json`. The pass does not create a tag.
2. **A disposable macOS account** on the architecture you will observe, with no prior Psyche Build state.
3. **The `v0.0.2` installer** for that architecture, for G4.
4. **A durable place for evidence** outside the repository. Keep digests, enumerated state, and short sanitized excerpts. Do not keep raw prompts, terminal history, repository contents, environment dumps, or personal paths.

One manifest covers one host and one artifact set. Record the workflow run and attempt alongside it.

## Identify the candidate

Copy [`docs/templates/beta-acceptance-candidate.json`](./templates/beta-acceptance-candidate.json) to the evidence location and fill in:

| Field | Value |
|---|---|
| `candidate.sha` | The 40-character commit the workflow built |
| `candidate.id` | `rc-` followed by the first 12 characters of that SHA |
| `candidate.version` | The final `MAJOR.MINOR.PATCH` embedded in the build; never a prerelease |
| `candidate.provenanceSha256`, `candidate.sha256sumsSha256` | SHA-256 of the two retained files |
| `artifacts` | Both DMGs: architecture, file name, SHA-256, as listed in `SHA256SUMS` |
| `host` | macOS version, architecture, and machine class of the observing host |
| `upgradeBaseline.filename`, `upgradeBaseline.sha256` | The `v0.0.2` DMG you will install for G4 |

The template fails validation until these are filled. Then check it against the candidate's own files:

```sh
pnpm acceptance:validate:beta -- /absolute/path/to/manifest.json \
  --provenance /absolute/path/to/release-candidate-provenance.json \
  --sha256sums /absolute/path/to/SHA256SUMS
```

This confirms that the manifest names the same commit, version, and artifact hashes as the provenance, that the provenance records signing, notarization, stapling, and Gatekeeper acceptance for both builds, and that it records no tag, release, TestFlight upload, or Homebrew notification.

## Observe, in order

Run G1, then G2, then G3, then G4, on that one candidate. The rows are the case ledger on #555; their ids and titles are `BETA_ACCEPTANCE_ROWS` in `scripts/validate-beta-acceptance.mjs`.

| Gate | Rows | What is observed |
|---|---|---|
| G1 Install | `G1.1`–`G1.6` | Cask and direct-DMG install, bundle identity, `codesign`, Gatekeeper, notarization |
| G2 Ordinary lifecycle | `G2.1`–`G2.9` | Onboarding, project and pane, terminal, agent launch, keyboard, file and diff, merge and cleanup, two projects, restart |
| G3 Failure paths | `G3.1`–`G3.6` | Absent agent, interrupted Git mutation, kill mid-transition, full storage, unwritable storage, repository intact afterwards |
| G4 Upgrade and rollback | `G4.1`–`G4.4` | Candidate over `v0.0.2`, state preserved or quarantined, rollback, state after rollback |

This runbook fixes which rows are recorded and how. The checks themselves, and the invariant each failure case must hold, are in [Release acceptance](./RELEASE-ACCEPTANCE.md):

| Gate | Procedure or invariant |
|---|---|
| G1 | [Installation and first launch](./RELEASE-ACCEPTANCE.md#installation-and-first-launch) |
| G2 | [Clean-machine and ordinary lifecycle](./RELEASE-ACCEPTANCE.md#clean-machine-and-ordinary-lifecycle--239) and its subsections |
| G3 | [Failure-oriented acceptance](./RELEASE-ACCEPTANCE.md#failure-oriented-acceptance--239) |
| G4 | [Update, uninstall, and reinstall](./RELEASE-ACCEPTANCE.md#update-uninstall-and-reinstall), and the "Upgrade and rollback" row of the failure table |

Give every row one outcome:

| Outcome | Meaning | Also required |
|---|---|---|
| `succeeded` | Observed, and the expectation held | At least one evidence digest. For G3 and G4 rows, `workPreserved: true` |
| `failed` | Observed, and the expectation did not hold | Evidence; `messageClass` (`actionable`, `not_actionable`, or `none_shown`); `safeNextAction`; `workPreserved` |
| `recovery_required` | Observed, and the app asked for recovery | Evidence; `safeNextAction`; `workPreserved` |
| `gap` | Not observed | `gapReason` |
| `pending` | Not yet attempted | Nothing |

A gap is never a pass. If a case could not be staged, record `gap` with the reason.

For `G2.4`, record the agent that was launched: its registry id, its version if known, and `promptInArgv`. The validator requires `promptInArgv` to agree with the [published prompt-exposure limitation](./AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta), so the manifest and the limitation cannot disagree.

Free-text fields (`safeNextAction`, `gapReason`, `host.macOS`, `host.machineClass`, the agent version, and `sanitization.omissions`) are one line of at most 280 characters, and the validator refuses anything that looks like a home-directory path.

## Operator steps for `G2.7` and `G3.2`

The macOS app reads Git state: status, diff, log and worktrees. It has no merge, pull request or worktree cleanup action of its own; those belong to the CLI run from a source checkout. In the packaged app, Git is changed from a terminal pane. These two rows can therefore only be observed as Git work done in a pane, with the app's Git views as the thing under observation.

The [9 December owner ruling](https://github.com/OpenCoven/psyche-build/issues/555#issuecomment-7560832608) on #553 and #555 confirms that Git work done in a terminal pane of the installed app, observed through the app's Git views, is how these two rows are judged for the beta. Give each row the outcome its steps below produce. A step that could not be staged still makes the row a `gap` that names the step.

Type every command below in a terminal pane of the installed candidate, with the disposable repository open as the project. A digest means the SHA-256 of the command's output, for example `git status --porcelain=v2 --branch | shasum -a 256`. Keep the digests, never the output.

### `G2.7` Merge, pull request and cleanup

Use an authorized disposable private repository with a single initial commit on `main`, merge commits enabled and no unrelated automation. Use a disposable account with short-lived access limited to this repository and the permissions needed for contents and pull requests. Open its clean clone as a project. Keep the remote name, address and credentials out of the evidence.

1. Verify the intended disposable remote and branch. Take baseline digests of `git status --porcelain=v2 --branch` and `git worktree list --porcelain`.
2. Run `git worktree add ../g27 -b accept/g27`. Open a second pane, run `cd ../g27`, change one tracked file and commit it. Check for the worktree on `accept/g27` in the sidebar. Record stale state before reopening the project to refresh it.
3. **Pull request.** In the second pane run `git push -u origin accept/g27`. Verify the remote head matches the local commit. Use the GitHub REST API to open a pull request from `accept/g27` into `main`. Record whether it opened, omitting its number and address.
4. **Merge.** Verify the base and head, then merge through the REST API with the expected head SHA and a merge commit. Stop and reconcile any ambiguous response before retrying. In the first pane run `git pull --ff-only` and verify the second parent matches the feature commit. Check the merge in the app's recent commits and the clean tree on `main` in its status view.
5. **Cleanup.** Return the second shell to the primary clone before closing its view. Confirm no live session uses the disposable worktree. In the first pane run `git worktree remove ../g27` and `git branch -d accept/g27`. Check the worktree list again. Record any stale sidebar state before reopening the project and check the list after restoration.
6. Take both digests again and verify the expected changes. Run `git fsck --no-dangling` and require exit 0.

The row succeeds only if the pull request, merge, cleanup and observations all succeeded. Record each outcome in the sanitized evidence note. If a step could not be staged, record a `gap` naming it.

Afterwards sign out of the disposable account and revoke its temporary access. Delete the remote only with explicit authorization.

### `G3.2` A Git mutation interrupted part-way

1. In the disposable project, make two branches that change the same line of one tracked file, so a merge between them must stop. On the branch you will merge into, leave one other tracked file modified and one untracked file. That is the work that has to survive.
2. Take the baseline: the digests of `git rev-parse HEAD`, of each branch head, and of `git status --porcelain=v2 --branch`; and the SHA-256 of the modified file and of the untracked file.
3. Run `git merge <other-branch>`. It stops on the conflict. The merge is now part-way: `git rev-parse -q --verify MERGE_HEAD` prints a commit.
4. **Interrupt.** Without resolving anything, force-quit the app from outside it: Activity Monitor → Force Quit.
5. Open the app again and record what it shows:
   - the project and its pane come back, or the app says what it could not restore;
   - the status and diff views show the repository as it is: the conflicted file unmerged and the other modified file still modified, not a clean tree and not the tree from before the merge;
   - the app changed nothing: the digest of `git rev-parse HEAD` equals the baseline, and `MERGE_HEAD` is still there.
6. Run `git merge --abort` in the pane. Take every digest from step 2 again; each equals its baseline. Run `git fsck --no-dangling`; it exits 0.

Give the row one outcome:

| Outcome | When |
|---|---|
| `succeeded` | Steps 5 and 6 held as written |
| `recovery_required` | The app asked for a recovery step, and the baseline was restored after it |
| `failed` | The app showed a state the repository was not in, changed the repository, or the modified or untracked file did not survive |

`workPreserved` is `true` only if both files and both branch heads matched their baselines.

## Finish

1. List what you deliberately left out of the evidence in `sanitization.omissions`.
2. Have the retained evidence reviewed for protected data, by a second person where one is available, and record the reviewer's GitHub login in `sanitization`. People are named by GitHub login only.
3. Set `terminalState`:
   - `accepted` when every row is `succeeded`;
   - `not_accepted` when every row has an outcome other than `pending` and at least one did not succeed.
4. Validate for closure. Add `--require-accepted` when the manifest is offered as beta acceptance.

   ```sh
   pnpm acceptance:validate:beta -- /absolute/path/to/manifest.json \
     --provenance /absolute/path/to/release-candidate-provenance.json \
     --sha256sums /absolute/path/to/SHA256SUMS --require-complete
   ```

5. Link the manifest and its digest from #555, #474, and #553. Do not paste the evidence itself into an issue.

## If the candidate changes

A fix after freeze produces a new commit and therefore a [new candidate](./RELEASE-ACCEPTANCE.md#release-candidate-invariants-for-future-releases). Start a fresh manifest for the new `candidate.sha`. For this replacement, run all 25 Apple silicon rows in full. Preserve previous manifests unchanged.

## What this does not cover

G5 (signed update channel, [#477](https://github.com/OpenCoven/psyche-build/issues/477)), G6 (in-app support bundle, [#476](https://github.com/OpenCoven/psyche-build/issues/476)), and the numerical responsiveness targets stay with #474 for production.
