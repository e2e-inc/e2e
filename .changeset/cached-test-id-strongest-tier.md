---
'@e2e-dev/core': patch
---

A cached drag no longer drags from a same-named control without the recorded test ID once a look has found the source by that test ID, also when several such controls replace a source recorded by its position. A drag whose source or drop target was found by test ID, then replaced by several same-named controls without it, keeps looking for the test ID instead of stopping at once. It drags the recorded control if the test ID comes back. Otherwise it stops with the same `target-ambiguous` reason when the wait runs out, up to 15 seconds later (`REPLAY_STALE` under `--strict-cache`).
