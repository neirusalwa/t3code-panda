# Window resize

Resizing the window keeps the chat shell usable (sidebar or main content still present).

## Sub-features

- `resize-smaller` — shrink the viewport/window
- `resize-restore` — restore a larger size

## How to get to it (user POV)

- Drag the window edges, or use the OS window controls.

## Driving it with verify-t3code

Preconditions:

- App launch succeeded.

- **Shrink.** Set the page viewport or Electron window to roughly 1024×700.
- **Proof.** Seeded thread or Show sidebar / composer remains reachable; no blank document body.
- **Restore.** Set back to roughly 1280×800 and confirm the shell still renders.

## Gotchas

- Prefer CDP `Browser.setWindowBounds` / Playwright viewport APIs over OS-level wmctrl when under Xvfb.
