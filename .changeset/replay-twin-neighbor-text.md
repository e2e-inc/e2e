---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` replay pressing the wrong one of several controls with the same name after they change order: a step that names a text next to its control, as in `delete card Two`, now stops with `target-ambiguous` instead.

Older `e2e` versions read the recordings of such steps as `invalid-entry`, so upgrade every runner that shares the cache.
