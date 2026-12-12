# macOS public beta acceptance pass

**Owner:** [#555](https://github.com/OpenCoven/psyche-build/issues/555), under
[#553](https://github.com/OpenCoven/psyche-build/issues/553) and
[#474](https://github.com/OpenCoven/psyche-build/issues/474)

This runbook records gates G1–G4 on one packaged macOS release candidate in a
manifest that `pnpm acceptance:validate:beta` accepts. It is separate from the
[`v0.0.1` operator slice](./OPERATOR-ACCEPTANCE-SLICE.md), whose manifest and
validator stay pinned to that published release.

A valid manifest is a well-formed record of what an operator reports. The
validator checks shape and consistency; it observes nothing. Source tests,
the recovery harness, and a fake-agent run are not observations of the
candidate.

## Packaged observations from 22 November 2026

The Apple silicon operator manifest for `rc-4ed92de5903a` records 20 successful cases, three failures and two gaps. G1 installation and G4 upgrade and rollback succeeded. G2.4 failed during adapter discovery. G3.4 and G3.5 lost the workspace selection across restart under full or unwritable storage, while preserving the user repository. G2.7 still needs a disposable remote for the pull request flow. G3.2 still needs an interrupted Git operation initiated from the cockpit. All 25 Intel rows remain pending.

The retained manifest cross-checks against the candidate provenance and checksums. Its operator and sanitization attestations remain outstanding. On the replacement candidate, identify the new source and artifact digests, repeat the affected cases and run a smoke pass. Record fresh observations in the replacement manifest.

## Replacement candidate: what to observe again

The replacement candidate is cut from `main` after the pull requests below
land. Dependency updates, fixes to how the TUI runs commands, and changes to
tests and documentation landed between them and are in it too. The candidate
itself is whatever exact commit the `Release candidate` workflow builds; this
section fixes how far each row goes on it, not what it contains.

| Pull request | Change | In the candidate |
|---|---|---|
| #607 | Agent discovery from a Finder launch, clean native Coven launch, visible **Retry save** | Yes |
| #620 | Closing an attach client never types into its tmux session | Yes |
| #625 | A window reload reconciles project authority and re-attaches sessions | Yes |
| #621 | The sidebar lists only the Coven sessions the app launched | Yes |
| #627 | `cross-spawn` 7.1.2 in the root lockfile | Yes |
| #622 | ⌘⇧K toggles the composer; ⌘K clears the terminal | Yes (owner decision, 9 December) |
| #623 | Coven design for the shell; one Settings dialog | Yes (owner decision, 9 December) |
| #624 | Branched sidebar trees | Yes (owner decision, 9 December) |
| #636 | A re-attach stops when its pane closes; a workspace that was not restored is never saved over | Yes |

Every row gets a fresh observation and its own evidence digest in the new
manifest, on each architecture. Nothing is copied from the
`rc-4ed92de5903a` manifest. **Full** is the whole procedure for the row.
**Smoke** is the row's ordinary path, once, recorded with one evidence digest.

On Intel all 25 rows are **Full**: nothing has been observed there. On Apple
silicon:

| Row | Fixes only | With #622–#624 | Why |
|---|---|---|---|
| `G1.1`–`G1.6` | Full | Full | Install, identity, signature, Gatekeeper and notarization belong to the new DMGs |
| `G2.1` | Smoke | Full | #623 restyles the first-launch window |
| `G2.2` | Smoke | Full | #623 and #624 redraw the project and session tree |
| `G2.3` | Full | Full | #620 and #625 change how a pane attaches; #622 gives ⌘K to the terminal |
| `G2.4` | Full | Full | Failed on `rc-4ed92de5903a`; repaired by #607 |
| `G2.5` | Smoke | Full | #622 moves the composer shortcut; #623 adds ⌘, for Settings; #624 rebuilds the tree rows that take focus |
| `G2.6` | Smoke | Full | #624 redraws the file tree and moves its selection |
| `G2.7` | Full | Full | Not observed on `rc-4ed92de5903a` |
| `G2.8` | Full | Full | #621 changes which sessions each project lists |
| `G2.9` | Full | Full | #607 and #636 change workspace saving; #625 changes reconciliation at start |
| `G3.1` | Full | Full | #607 changes how installed agents are found |
| `G3.2` | Full | Full | Not observed on `rc-4ed92de5903a` |
| `G3.3` | Full | Full | #620, #625 and #636 change what happens to a live pane's client |
| `G3.4`, `G3.5` | Full | Full | Failed on `rc-4ed92de5903a`; repaired by #607 |
| `G3.6` | Full | Full | Checked after each `G3` case |
| `G4.1`, `G4.2` | Full | Full | #607 and #625 run against state written by `v0.0.2` |
| `G4.3`, `G4.4` | Smoke | Full | #623 ignores the saved appearance settings and must hand them back unchanged to `v0.0.2` after rollback |

Five observations ride on rows above. The first four are the packaged proof
the pull requests name for themselves:

- In `G2.3` and `G3.3`, after closing a pane's view and after the restart,
  check that the session's shell is the same process and that no stray newline
  or prompt appeared in it (#620).
- In `G2.9`, also reload the main window and confirm that the workspace
  returns and each terminal re-attaches at a live prompt (#625). If the
  packaged build offers no way to reload the window, say so in the row's
  evidence.
- In `G3.4` and `G3.5`, observe full storage and unwritable storage
  separately: the unsaved notice, **Retry save**, the repository untouched, and
  the new selection kept after writes are restored and the app is restarted
  (#607).
- In `G2.9`, after the row itself, quit the app, keep a copy of
  `~/.psyche/macos-app/workspace-v3.json`, replace its content with `{` and
  reopen the app. It says that the saved workspace was not restored, and the
  file still holds `{` after the window is hidden and after the app quits. Put
  the copy back and confirm that the projects and panes return (#636).
- If #623 is in the candidate: before `G4.1`, choose a theme other than the
  default in `v0.0.2`, turn vibrancy on and move the opacity. The candidate
  has none of those controls; it ignores the saved values and keeps them in
  storage. In `G4.4`, record whether `v0.0.2` shows the earlier choices after
  rollback. If it does not, that is state dropped without a report, and the
  row says so.

## What you need before you start

1. **A candidate.** One run of the non-publishing
   [`Release candidate` workflow](./RELEASE.md#release-candidate-builds) on an
   exact commit of `main`, with its two DMGs, `SHA256SUMS`, and
   `release-candidate-provenance.json`. The pass does not create a tag.
2. **A disposable macOS account** on the architecture you will observe, with no
   prior Psyche Build state.
3. **The `v0.0.2` installer** for that architecture, for G4.
4. **A durable place for evidence** outside the repository. Keep digests,
   enumerated state, and short sanitized excerpts. Do not keep raw prompts,
   terminal history, repository contents, environment dumps, or personal paths.

One manifest covers one host. Observe the other architecture in a second
manifest.

## Identify the candidate

Copy [`docs/templates/beta-acceptance-candidate.json`](./templates/beta-acceptance-candidate.json)
to the evidence location and fill in:

| Field | Value |
|---|---|
| `candidate.sha` | The 40-character commit the workflow built |
| `candidate.id` | `rc-` followed by the first 12 characters of that SHA |
| `candidate.version` | The final `MAJOR.MINOR.PATCH` embedded in the build; never a prerelease |
| `candidate.provenanceSha256`, `candidate.sha256sumsSha256` | SHA-256 of the two retained files |
| `artifacts` | Both DMGs: architecture, file name, SHA-256, as listed in `SHA256SUMS` |
| `host` | macOS version, architecture, and machine class of the observing host |
| `upgradeBaseline.filename`, `upgradeBaseline.sha256` | The `v0.0.2` DMG you will install for G4 |

The template fails validation until these are filled. Then check it against the
candidate's own files:

```sh
pnpm acceptance:validate:beta -- /absolute/path/to/manifest.json \
  --provenance /absolute/path/to/release-candidate-provenance.json \
  --sha256sums /absolute/path/to/SHA256SUMS
```

This confirms that the manifest names the same commit, version, and artifact
hashes as the provenance, that the provenance records signing, notarization,
stapling, and Gatekeeper acceptance for both builds, and that it records no
tag, release, TestFlight upload, or Homebrew notification.

## Observe, in order

Run G1, then G2, then G3, then G4, on that one candidate. The rows are the
case ledger on #555; their ids and titles are `BETA_ACCEPTANCE_ROWS` in
`scripts/validate-beta-acceptance.mjs`.

| Gate | Rows | What is observed |
|---|---|---|
| G1 Install | `G1.1`–`G1.6` | Cask and direct-DMG install, bundle identity, `codesign`, Gatekeeper, notarization |
| G2 Ordinary lifecycle | `G2.1`–`G2.9` | Onboarding, project and pane, terminal, agent launch, keyboard, file and diff, merge and cleanup, two projects, restart |
| G3 Failure paths | `G3.1`–`G3.6` | Absent agent, interrupted Git mutation, kill mid-transition, full storage, unwritable storage, repository intact afterwards |
| G4 Upgrade and rollback | `G4.1`–`G4.4` | Candidate over `v0.0.2`, state preserved or quarantined, rollback, state after rollback |

This runbook fixes which rows are recorded and how. The checks themselves, and
the invariant each failure case must hold, are in
[Release acceptance](./RELEASE-ACCEPTANCE.md):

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

A gap is never a pass. If a case could not be staged, record `gap` with the
reason.

For `G2.4`, record the agent that was launched: its registry id, its version if
known, and `promptInArgv`. The validator requires `promptInArgv` to agree with
the [published prompt-exposure limitation](./AGENT-PROMPT-TRANSPORT.md#known-limitation-in-the-macos-public-beta),
so the manifest and the limitation cannot disagree.

Free-text fields (`safeNextAction`, `gapReason`, `host.macOS`,
`host.machineClass`, the agent version, and `sanitization.omissions`) are one
line of at most 280 characters, and the validator refuses anything that looks
like a home-directory path.

## Operator steps for `G2.7` and `G3.2`

The macOS app reads Git state: status, diff, log and worktrees. It has no
merge, pull request or worktree cleanup action of its own; those belong to the
CLI run from a source checkout. In the packaged app, Git is changed from a
terminal pane. These two rows can therefore only be observed as Git work done
in a pane, with the app's Git views as the thing under observation.

The owner ruled on 9 December, recorded on #553 and #555, that Git work done
in a terminal pane of the installed app, observed through the app's Git views,
is how these two rows are judged for the beta. Give each row the outcome its
steps below produce. A step that could not be staged still makes the row a
`gap` that names the step.

Type every command below in a terminal pane of the installed candidate, with
the disposable repository open as the project. A digest means the SHA-256 of
the command's output, for example
`git status --porcelain=v2 --branch | shasum -a 256`. Keep the digests, never
the output.

### `G2.7` Merge, pull request and cleanup

Before you start:

1. Create an empty private repository for this pass, under an account you
   control, on the Git host `gh` talks to. Push one commit to `main`.
2. Create an access token limited to that one repository, with read and write
   access to contents and pull requests, expiring within a day. Run
   `gh auth login` with it inside the disposable macOS account, nowhere else.
3. Clone the repository in the disposable account and open the clone as the
   project.

Record neither the repository's name or address nor the token. Evidence calls
it "disposable private remote".

Then:

1. Take the baseline digests of `git status --porcelain=v2 --branch` and
   `git worktree list --porcelain`.
2. Run `git worktree add ../g27 -b accept/g27`. Open a second pane, `cd ../g27`,
   change one tracked file and commit it. The app's worktree view lists the new
   worktree on `accept/g27`.
3. **Pull request.** In the second pane run `git push -u origin accept/g27` and
   `gh pr create --base main --fill`. Record whether a pull request opened, not
   its number or address.
4. **Merge.** Run `gh pr merge --merge`. In the first pane run
   `git pull --ff-only`. The app's log view shows the merge, and its status view
   shows a clean tree on `main`.
5. **Cleanup.** Close the second pane, then run `git worktree remove ../g27`,
   `git branch -d accept/g27` and `git worktree prune` in the first. The
   worktree is gone from the app's worktree view, and no pane or session is
   left pointing at the removed directory without saying so.
6. Take the two digests again and run `git fsck --no-dangling`; it exits 0.

The row succeeds only if all three steps in bold did. Record each step's
outcome in the sanitized note whose digest is the row's evidence. If one step
could not be staged, the row is a `gap` that names it.

Afterwards run `gh auth logout`, revoke the token and delete the repository.

### `G3.2` A Git mutation interrupted part-way

1. In the disposable project, make two branches that change the same line of
   one tracked file, so a merge between them must stop. On the branch you will
   merge into, leave one other tracked file modified and one untracked file.
   That is the work that has to survive.
2. Take the baseline: the digests of `git rev-parse HEAD`, of each branch head,
   and of `git status --porcelain=v2 --branch`; and the SHA-256 of the modified
   file and of the untracked file.
3. Run `git merge <other-branch>`. It stops on the conflict. The merge is now
   part-way: `git rev-parse -q --verify MERGE_HEAD` prints a commit.
4. **Interrupt.** Without resolving anything, force-quit the app from outside
   it: Activity Monitor → Force Quit.
5. Open the app again and record what it shows:
   - the project and its pane come back, or the app says what it could not
     restore;
   - the status and diff views show the repository as it is: the conflicted
     file unmerged and the other modified file still modified, not a clean
     tree and not the tree from before the merge;
   - the app changed nothing: the digest of `git rev-parse HEAD` equals the
     baseline, and `MERGE_HEAD` is still there.
6. Run `git merge --abort` in the pane. Take every digest from step 2 again;
   each equals its baseline. Run `git fsck --no-dangling`; it exits 0.

Give the row one outcome:

| Outcome | When |
|---|---|
| `succeeded` | Steps 5 and 6 held as written |
| `recovery_required` | The app asked for a recovery step, and the baseline was restored after it |
| `failed` | The app showed a state the repository was not in, changed the repository, or the modified or untracked file did not survive |

`workPreserved` is `true` only if both files and both branch heads matched
their baselines.

## Finish

1. List what you deliberately left out of the evidence in
   `sanitization.omissions`.
2. Have the retained evidence reviewed for protected data, by a second person
   where one is available, and record the reviewer's GitHub login in
   `sanitization`. People are named by GitHub login only.
3. Set `terminalState`:
   - `accepted` when every row is `succeeded`;
   - `not_accepted` when every row has an outcome other than `pending` and at
     least one did not succeed.
4. Validate for closure:

```sh
pnpm acceptance:validate:beta -- /absolute/path/to/manifest.json \
  --provenance /absolute/path/to/release-candidate-provenance.json \
  --sha256sums /absolute/path/to/SHA256SUMS --require-complete
```

   Add `--require-accepted` when the manifest is offered as beta acceptance.
5. Link the manifest and its digest from #555, #474, and #553. Do not paste the
   evidence itself into an issue.

## If the candidate changes

A fix after freeze produces a new commit and therefore a new candidate
([release-candidate invariants](./RELEASE-ACCEPTANCE.md#release-candidate-invariants-for-future-releases)).
Start a new manifest for the new `candidate.sha`. Repeat the rows the fix
affects and a smoke pass of the rest; carry nothing over by editing the
identity of an old manifest.

## What this does not cover

G5 (signed update channel, [#477](https://github.com/OpenCoven/psyche-build/issues/477)),
G6 (in-app support bundle, [#476](https://github.com/OpenCoven/psyche-build/issues/476)),
and the numerical responsiveness targets stay with #474 for production.
