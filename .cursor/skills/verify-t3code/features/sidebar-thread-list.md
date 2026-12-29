# Sidebar thread list

The left sidebar lists threads from the current environment, including the seeded release-check thread.

## Sub-features

- `list-visible` — at least one `li[data-thread-item]` is shown
- `list-seeded` — the seeded title is present

## How to get to it (user POV)

- Open the app; the sidebar is the default left chrome of the chat shell.

## Driving it with verify-t3code

Preconditions:

- App launch succeeded in this session.

- **Observe list.** Run `… run sidebar-thread-list`. Count `li[data-thread-item]` ≥ 1 and assert text `Release launch check`.
- **Proof.** Screenshot shows the thread list.

## Gotchas

- Collapsed sidebar hides rows; expand with Control+B or the Show sidebar control first.
