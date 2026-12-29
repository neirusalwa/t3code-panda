# App launch

The desktop app starts under CDP, shows a main window, and renders the seeded sidebar without a blank shell.

## Sub-features

- `launch-devtools` — DevTools endpoint appears on stderr
- `launch-window` — at least one BrowserWindow page is attached
- `launch-sidebar` — seeded thread row is visible

## How to get to it (user POV)

- Launch T3 Code desktop (packaged or unpackaged Electron with `apps/desktop`).

## Driving it with verify-t3code

Preconditions:

- `doctor` passes.
- Fixture DB is seeded into a disposable `T3CODE_HOME`.

- **Start app.** Run `node --experimental-strip-types scripts/verify/cli.ts run app-launch`. Electron starts with `--remote-debugging-port=0` and software-rendering flags under `xvfb-run` on Linux.
- **Proof.** `li[data-thread-item]` containing `Release launch check` is visible. Screenshot `app-launch/after.png` shows the sidebar.

## Gotchas

- Packaged builds disable Node inspect; CDP must use the Chromium DevTools port, not `--inspect`.
- A backend that fails to start leaves a blank or error window; the thread wait fails and the screenshot shows the failure.
