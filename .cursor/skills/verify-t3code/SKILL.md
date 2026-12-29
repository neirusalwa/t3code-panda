---
name: verify-t3code
description: Drive T3 Code's Electron desktop UI (and the web UI it embeds) like a user via CDP. Use when verifying a UI change, proving a feature still works, capturing screenshots/video, or running property-based UI sequences before handing work back.
---

# Verify T3 Code (desktop / web UI)

Scripted user-path verification for T3 Code. Prefer this over inventing a one-off Playwright script. The feature map under `features/` is the source of truth for what to prove.

## Launch

Never drive `~/.t3/userdata`. The harness creates a disposable `T3CODE_HOME`, seeds `scripts/fixtures/desktop-launch/statev2.sqlite`, and ensures the fixture project cwd `/tmp/t3-launch-check-workspace` exists (terminal open and workspace checks need a real directory).

```sh
# From repo root, after deps are installed (vp i).
vp run build:desktop   # once, or when UI/server bundles changed
node --experimental-strip-types scripts/verify/cli.ts doctor
node --experimental-strip-types scripts/verify/cli.ts list
node --experimental-strip-types scripts/verify/cli.ts run sidebar-thread-select
node --experimental-strip-types scripts/verify/cli.ts all
node --experimental-strip-types scripts/verify/cli.ts property --seed 42
```

Root shortcut (same CLI): `vp run verify -- <args>` when the `verify` script is present.

Linux cloud VMs with no GPU: the CLI wraps Electron in `xvfb-run -a` and passes Chromium software-rendering flags (`--disable-gpu`, `--use-gl=swiftshader`, `--disable-software-rasterizer` is never set). Behaviour only; do not assert timings.

Ready means the seeded thread title `Release launch check` is visible in the sidebar (`li[data-thread-item]`), not merely that DevTools answered.

Teardown: the CLI kills only the Electron PID it spawned (SIGTERM then SIGKILL), closes the CDP session, and removes the temp home. Proof under `--artifacts-dir` (default `artifacts/verify/<run-id>`) is kept.

## Doctor

```sh
node --experimental-strip-types scripts/verify/cli.ts doctor
```

Checks: Node can resolve the Electron binary, `apps/desktop/dist-electron` exists (or `--executable`/`--app` overrides), `xvfb-run` and `ffmpeg` are on PATH on Linux, and the fixture DB is readable. Exit non-zero when the instance is not worth driving.

## Drive

Feature recipes live in `.cursor/skills/verify-t3code/features/` and are executed by `scripts/verify/features.ts`. Prefer stable handles:

| Handle                                        | Meaning                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `li[data-thread-item]`                        | Sidebar thread row                                                                   |
| `[data-testid="composer-editor"]`             | Composer textbox                                                                     |
| `[data-testid="command-palette"]`             | Command palette                                                                      |
| `[data-chat-provider-model-picker]`           | Model picker trigger                                                                 |
| `role=button` name `Settings`                 | Settings entry                                                                       |
| `role=button` name `/Toggle terminal drawer/` | Terminal drawer (Ghostty: `aside[aria-label=Terminal]`, `textarea.t3-ghostty-input`) |
| `[data-sidebar="rail"]`                       | Sidebar resize rail                                                                  |

Keyboard: Control on Linux/Windows (Electron maps Mod accordingly). Examples: Control+K palette, Control+B sidebar, Control+J terminal, Control+D diff, Control+Shift+M model picker.

## Evidence

Each `run` / `all` / `property` writes under the artifacts dir:

- `report.json` — pass/fail per feature, seed, console errors, long tasks
- `screenshots/*.png` — before/after for each feature
- `video.webm` or `video.mp4` when capture is available (CDP screencast or ffmpeg on `$DISPLAY`)
- `console.ndjson` — page errors and console messages
- `longtasks.ndjson` — PerformanceObserver long-task entries (logged, not timed as pass/fail)

Proof standards: exercise the real UI path; capture action and resulting state; no mocks of the UI. Behaviour only — never fail a run for duration thresholds.

## Cleanup

```sh
node --experimental-strip-types scripts/verify/cli.ts cleanup
```

Stops a leftover verify Electron if the previous run recorded its PID under the artifacts dir. Does not delete artifacts.

## Helpers

| Command                 | Purpose                                     |
| ----------------------- | ------------------------------------------- |
| `… list`                | Print feature IDs from the map              |
| `… doctor`              | Readiness check                             |
| `… run <id>`            | One feature                                 |
| `… all`                 | Every mapped feature in one app session     |
| `… property --seed <n>` | Seeded random action sequences + invariants |
| `… cleanup`             | Kill a stranded verify PID                  |

Optional flags: `--artifacts-dir <path>`, `--executable <electron>`, `--app <apps/desktop>`, `--no-video`.

## Isolation

Two verify runs must use different artifacts dirs and let the CLI allocate its own temp `T3CODE_HOME`. Do not point the harness at a developer's live install. Do not open the printed pairing URL from a shared session while verify owns the window.

## Maintenance

When UI entry points or selectors change, update the matching file under `features/` and the runner in `scripts/verify/features.ts`. Use `/maintain-verification-skill` for a full map audit.
