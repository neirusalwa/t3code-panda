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
- **Proof.** Terminal chrome appears (`.xterm`, `Find in terminal`, or an expanded drawer region). Toggle again to close for later features.

## Gotchas

- First open may create a session; wait for the drawer, not for a shell prompt.
