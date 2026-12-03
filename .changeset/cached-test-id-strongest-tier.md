---
'@e2e-dev/core': patch
---

A cached drag whose source or drop target was found by its test ID, then replaced by several same-named controls without that test ID, keeps looking for the test ID instead of stopping at once. It drags the recorded control if the test ID comes back; otherwise it stops with the same `target-ambiguous` reason when the wait runs out, up to 15 seconds later (`REPLAY_STALE` under `--strict-cache`).
