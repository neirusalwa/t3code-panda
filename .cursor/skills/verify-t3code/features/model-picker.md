# Model picker

Users open the provider/model picker from the composer chrome.

## Sub-features

- `picker-open` — click `[data-chat-provider-model-picker]` or Control+Shift+M
- `picker-content` — `[data-model-picker-content]` appears

## How to get to it (user POV)

- Click the model/provider chip near the composer.
- Press Mod+Shift+M.

## Driving it with verify-t3code

Preconditions:

- A thread or draft with composer chrome is visible.

- **Open.** Click `[data-chat-provider-model-picker]` or press Control+Shift+M.
- **Proof.** `[data-model-picker-content]` is visible, or a listbox of models appears. Escape closes it.

## Gotchas

- With no providers configured, the picker may show an empty or settings prompt; that is still a successful open if the popover appears.
