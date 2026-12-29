---
name: empirical-research
description: Prove claims with a live repro. Use when investigating a bug, a perf claim, or whether a change is done.
---

# Empirical research

A claim is unproven until a live run shows it.

- Reproduce on the real app or the real script before changing code. Keep the command, SHA, OS, and observed output.
- For performance, compare refs on one machine with interleaved ABBA runs: `vp run report:server ab <checkoutA> <checkoutB>` (same for `report:client` and `report:wire`). Isolated runs on a loaded machine say nothing. See `docs/internals/16_performance-regressions.md`.
- Block only on a live repro. A theory, a type error you have not run, or a screenshot of unrelated UI is not a blocker.
- After the change, rerun the same repro. The after run is the proof.
- UI claims need the rendered flow, not a single still of the first paint. Use `test-t3-app` or `test-t3-mobile`.
- If the platform or fixture is missing, say what you could not run. Do not fill the gap with a guess.
