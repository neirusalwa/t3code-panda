# Command palette

The command palette searches and runs app actions.

## Sub-features

- `palette-open` — Control+K shows `[data-testid="command-palette"]`
- `palette-close` — Escape dismisses it

## How to get to it (user POV)

- Press Mod+K.
- Run Open command palette from menus when present.

## Driving it with verify-t3code

Preconditions:

- Chat shell is ready; blur focused text fields first.

- **Open.** Press Control+K. Wait for `[data-testid="command-palette"]`.
- **Close.** Press Escape. Palette is detached or hidden.
- **Proof.** Screenshots open and closed.

## Gotchas

- Opening while the composer is focused still works; closing must not leave a stuck modal layer.
