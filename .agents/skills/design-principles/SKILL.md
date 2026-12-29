---
name: design-principles
description: How this codebase wants code shaped. Use when writing or reviewing a change so the diff stays small, local, and unsurprising.
---

# Design principles

Read the matching `docs/internals/` page before changing that area. Mechanics live in types, lints, and tests.

- Smallest model that makes the correct behavior unsurprising. Do not keep complexity because it already exists, and do not add machinery that looks architectural.
- Complexity belongs at the adapter boundary. Orchestration stays pure. UI stays dumb.
- Non-rendering client logic goes in `packages/client-runtime`. Search for copies before fixing one app.
- Wire changes go in `packages/contracts`. Server features are Effect services with thin transport handlers.
- `apps/web/src/components/ui` exports own their look. Layout classes belong on the parent.
- Inferred types over annotations. `any` is the enemy. Default to no comment.
- React effects only synchronize with external systems. Derive in render; act in handlers.
- A user-visible change ships on web, desktop, and both mobile clients unless `docs/internals/18_client-parity.md` says otherwise.
- Prefer the existing command, helper, or service over a new one. If a rule fights the task, say so and get a human sign-off.
