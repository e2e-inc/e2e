---
'e2e': patch
'@e2e-dev/core': patch
---

Fix early `REPLAY_STALE` failures in strict replay when `agent.act` has an explicit `timeout` and a result arrives late. A mismatch can now take nearly the full timeout to fail. With an explicit `timeout`, a stalled screen read during a recorded check now ends in `REPLAY_STALE`, so a retry no longer repeats the recorded actions.
