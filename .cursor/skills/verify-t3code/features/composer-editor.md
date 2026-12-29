# Composer editor

The chat composer accepts typed text for the active thread or draft.

## Sub-features

- `composer-visible` — `[data-testid="composer-editor"]` is present
- `composer-type` — typing updates the editor content

## How to get to it (user POV)

- Open any thread; the composer sits at the bottom of the chat view.

## Driving it with verify-t3code

Preconditions:

- A thread is open (run `sidebar-thread-select` first or rely on `all` order).

- **Focus.** Click `[data-testid="composer-editor"]`.
- **Type.** Fill a distinctive string such as `verify-composer-ping`.
- **Proof.** Editor text contains that string. Screenshot shows the composer.

## Gotchas

- TipTap uses a contenteditable; prefer `click` + `keyboard.type` over `fill` when Playwright fill is flaky.
