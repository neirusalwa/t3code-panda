---
name: project-goals
description: This fork's goal. Use when choosing what to change, how large a change may be, and whether a result is ready to upstream.
---

# Project goals

Make T3 Code measurably faster and smoother on Windows and macOS. Measure; do not guess.

- Prefer a small change with a before/after number over a rewrite.
- Keep the diff easy to upstream: one problem, existing commands, no fork-only product behavior unless the owner asked.
- Verify on the OS the claim names. A Linux-only run does not prove a Windows or macOS feel win.
- Use the repo's real scripts (`vp run report:server`, `vp run report:client`, `vp run profile:startup`, desktop smoke) rather than invented harnesses.
- Do not trade correctness, remote/tunnel behavior, or client parity for a local speedup.
- If you cannot measure it, do not claim it.
