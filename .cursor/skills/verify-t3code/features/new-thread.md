# New thread

Users start a new chat from the sidebar or keyboard.

## Sub-features

- `new-keyboard` — Control+N opens a new draft/thread composer
- `new-composer` — composer editor is ready for input

## How to get to it (user POV)

- Press Mod+N / Mod+Shift+O.
- Use the New thread control in the sidebar header/footer.
- Desktop menu File → New thread when present.

## Driving it with verify-t3code

Preconditions:

- Chat shell is ready.

- **Create.** Press Control+N.
- **Proof.** `[data-testid="composer-editor"]` is visible and focused or focusable; URL or draft markers reflect a new chat when the app navigates.

## Gotchas

- Without a project, some builds open a draft that still needs a project; the composer presence is the success signal for this map entry.
