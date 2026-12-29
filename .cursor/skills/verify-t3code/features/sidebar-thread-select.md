# Sidebar thread select

Clicking a thread opens its chat view and shows stored messages.

## Sub-features

- `select-click` — activate a thread row
- `select-message` — user/agent message text appears in the timeline

## How to get to it (user POV)

- Click a thread row in the sidebar.
- Use recent-thread shortcuts after multiple threads exist.

## Driving it with verify-t3code

Preconditions:

- Seeded thread `Release launch check` is listed.

- **Open thread.** Click `li[data-thread-item]` with that title.
- **Proof.** Text `The release opens and shows this thread.` is visible. Row has `aria-current="page"` when applicable.

## Gotchas

- Click the row card (`[data-testid="sidebar-row-card"]`) when the outer `li` is not the hit target.
