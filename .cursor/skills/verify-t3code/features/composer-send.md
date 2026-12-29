# Composer send

Sending from the composer adds a user message to the timeline.

## Sub-features

- `send-button` — Send message control
- `send-enter` — Enter submits when the editor allows it

## How to get to it (user POV)

- Type in the composer and click Send message, or press Enter.

## Driving it with verify-t3code

Preconditions:

- Thread is open; Replay/dev provider may be absent in packaged desktop — sending still must not crash the UI.
- Composer contains non-empty text.

- **Send.** Click `role=button` name `/^(Submit message|Send message)$/` (or press Enter). Full composer chrome labels the control `Submit message`; collapsed chrome uses `Send message`.
- **Proof.** A new `[data-user-message-body]` appears, or the composer clears and no uncaught error is logged. If the environment has no runnable provider, accept a visible error toast without blanking the shell; record that in the report notes.

## Gotchas

- Packaged smoke fixture may lack the Replay provider. Do not fail solely because the agent turn does not complete; fail on blank screen, crash, or missing send affordance.
