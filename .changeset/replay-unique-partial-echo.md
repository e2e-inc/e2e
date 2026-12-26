---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` recording a `unique()` step whose confirmation shows only part of the fresh value, such as `Created Acme 176653…`.

That recording replayed until the shown digits changed and then failed as stale, so the step now reports `param-collision` and is not recorded.
