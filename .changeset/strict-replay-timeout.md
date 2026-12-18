---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` failing too early with `REPLAY_STALE` when a result arrives late during strict replay and the call has an explicit `timeout`.
