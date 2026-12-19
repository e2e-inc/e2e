---
'e2e': patch
'@e2e-dev/core': patch
---

Fix early `REPLAY_STALE` failures in strict replay when `agent.act` has an explicit `timeout` and a result arrives late on the expected screen. A mismatch can now take nearly the full timeout to fail.
