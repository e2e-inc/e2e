---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` failing early with `REPLAY_STALE` when a result arrives late on the expected screen during strict replay. With an explicit `timeout`, a mismatch on that screen can take nearly the full timeout to fail.
