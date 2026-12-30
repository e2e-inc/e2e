---
'e2e': patch
'@e2e-dev/core': patch
---

Fix early `REPLAY_STALE` failures in strict replay when `agent.act` has an explicit `timeout` and a result arrives late on the expected screen. A mismatch can now take nearly the full timeout to fail. With an explicit `timeout`, a stalled read while checking the final screen now ends in `REPLAY_STALE`, so a retry no longer repeats the recorded actions. If no end screen could be read, the error now says so instead of telling you to re-record the step.
