# Settings

Settings opens as a modal route over the chat shell.

## Sub-features

- `settings-open` — navigate to `/settings` via the Settings control
- `settings-nav` — `[data-settings-section]` entries are listed

## How to get to it (user POV)

- Click Settings in the sidebar footer.
- Press Cmd/Ctrl+, on desktop (menu).
- Command palette → Open settings.

## Driving it with verify-t3code

Preconditions:

- Chat shell is ready.

- **Open.** Click `role=button` name `Settings` (or the sidebar Settings item).
- **Proof.** A settings section marker `[data-settings-section]` is visible, or the URL contains `/settings`.
- **Close.** Press Escape or use Back so later features see the chat shell.

## Gotchas

- Utility pages replace the thread list with a Back control; always return before other recipes.
