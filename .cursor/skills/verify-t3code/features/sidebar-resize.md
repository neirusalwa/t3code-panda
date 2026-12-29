# Sidebar resize

Users drag the sidebar rail to change width.

## Sub-features

- `resize-drag` — drag `[data-sidebar="rail"]` or `[data-slot="sidebar-rail"]`

## How to get to it (user POV)

- Drag the vertical rail between the sidebar and the main chat.

## Driving it with verify-t3code

Preconditions:

- Sidebar is expanded.

- **Drag rail.** Locate `[data-sidebar="rail"], [data-slot="sidebar-rail"]`, drag ~40px horizontally.
- **Proof.** Sidebar width attribute or bounding box changed; UI still shows the seeded thread.

## Gotchas

- If the rail is missing (mobile layout), report unmet precondition rather than clicking elsewhere.
