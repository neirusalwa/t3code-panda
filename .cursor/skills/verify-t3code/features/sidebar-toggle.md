# Sidebar toggle

Users can collapse and expand the chat sidebar.

## Sub-features

- `toggle-keyboard` — Control+B (Mod+B) flips visibility
- `toggle-trigger` — Show sidebar control restores it when collapsed

## How to get to it (user POV)

- Press Mod+B.
- Use the sidebar rail / trigger control.

## Driving it with verify-t3code

Preconditions:

- Chat shell is visible.

- **Collapse.** Press Control+B. Sidebar content for thread rows is hidden or `Show sidebar` appears.
- **Expand.** Press Control+B again. Seeded thread row is visible again.
- **Proof.** Screenshots before/after each toggle.

## Gotchas

- Focus inside a text field can eat the key; blur the composer first.
