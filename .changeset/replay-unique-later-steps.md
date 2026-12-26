---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a step that follows a `unique()` step replaying on the previous run's value.

`agent.act` no longer records a step that repeats a fresh value from an earlier step, unless the step's own instruction or params carry that value. Delete the recordings of such steps, because one saved before this fix still replays.
