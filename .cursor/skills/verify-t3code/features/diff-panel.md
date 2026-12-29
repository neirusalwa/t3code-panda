# Diff panel

Users toggle the diff / changes surface for the active thread workspace.

## Sub-features

- `diff-toggle` — Control+D opens or focuses the diff panel

## How to get to it (user POV)

- Press Mod+D.
- Open the diff entry from the right panel tabs when present.

## Driving it with verify-t3code

Preconditions:

- Chat shell is ready. The seeded fixture may have no git changes.

- **Toggle.** Press Control+D.
- **Proof.** Diff UI appears (file tree, empty state, or panel chrome). Empty diffs still count as open. Toggle closed afterward.

## Gotchas

- An empty working tree is not a failure. A blank full-window whiteout is.
