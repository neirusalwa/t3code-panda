# Terminal drawer

Users toggle the per-thread terminal drawer.

## Sub-features

- `terminal-toggle-key` — Control+J
- `terminal-toggle-button` — Toggle terminal drawer control

## How to get to it (user POV)

- Press Mod+J.
- Click the terminal toggle in the panel layout controls.

## Driving it with verify-t3code

Preconditions:

- A thread is open.

- **Open.** Press Control+J or click `role=button` name `/Toggle terminal drawer/`.
- **Proof.** Terminal chrome appears (`aside[aria-label=Terminal]`, `textarea.t3-ghostty-input` / `Terminal input`, or legacy `.xterm`). Toggle again to close for later features.

## Gotchas

- Desktop uses Ghostty (`t3-ghostty-input`), not xterm; wait for that chrome, not a shell prompt.
- Do not treat `aria-pressed=true` alone as success — the drawer opens optimistically and can still log `terminal open failed` when the project cwd is missing.
- The verify launcher creates `/tmp/t3-launch-check-workspace` to match the desktop-launch fixture.
