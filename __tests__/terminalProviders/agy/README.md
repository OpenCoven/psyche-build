# Antigravity CLI terminal checks

Open a project terminal and type `agy` yourself. Google Antigravity CLI keeps its own composer and approval prompts. Gemini CLI is a separate program. A pane label does not establish sign-in, permission or readiness.

## Reproduce a reference insertion

Use a disposable project with synthetic files. In a build with the shared attachment controls, type a draft followed by a space. Choose **Attach → Antigravity → Choose files**, select a project file, then choose **Antigravity references**. Alternatively, drop files on the terminal and select Antigravity in review. Escape cancels review. Check the draft before submitting. Insertion starts at the cursor, so a missing separator can join a quoted path to the preceding word.

Expect quoted path text without an automatic Enter. A path ending in `.png` proves neither image recognition nor upload. If the controls are absent, use the CLI’s own supported input methods. Check the [Google shortcut guide](https://antigravity.google/docs/cheatsheet/) against the installed version. Test clipboard gestures separately in an isolated graphical account. Stop at the sign-in or permission boundary unless the operator has authorized further testing.

## Routine regressions

After [bootstrap](../../../CONTRIBUTING.md#public-contributor-loop), run the planner tests from the repository root. The regular Vitest suite includes them.

```bash
pnpm exec vitest run __tests__/terminalProviders/agy
```

## Offline WebKit checks

The desktop terminal maintainer runs the following check before merging changes to terminal input, rendering, the provider registry or attachment review, and again on the combined candidate. CI runs the planner through Vitest. This separate check needs an existing Playwright WebKit compatible with the repository version. For a nonstandard installation set `AGY_WEBKIT` to the absolute path of its trusted launcher.

From the repository root, exercise the committed frontend beside the tests. The entrypoint includes reference scenarios automatically when the shared attachment controls are present. A checkout without them reports that coverage as skipped.

```bash
node --test __tests__/terminalProviders/agy/shell.browser.mjs
```

To require attachment coverage, point `AGY_CANDIDATE` at a trusted checkout with the controls and matching generated bundles. Replace the example path with the candidate root, or use `$PWD` to require them locally. This command fails if the controls are missing.

```bash
AGY_CANDIDATE=/path/to/checkout node --test __tests__/terminalProviders/agy/shell.browser.mjs
```

Record the source revisions for the tests and the candidate separately. The tests exercise real xterm rendering and keyboard input with simulated Tauri session, PTY, dialog, drag and file metadata callbacks. They inspect outgoing bytes in memory and watch for extra input for 150 ms after the final action. Later writes are outside that observation window. They do not start a provider, authenticate, submit prompts or verify Finder, the system clipboard, native filesystem checks or model consumption.
