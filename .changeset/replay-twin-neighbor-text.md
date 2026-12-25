---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` replay pressing the wrong one of several controls with the same name after they change order, such as the `Delete` button of another card.

When the step names a text next to the control, as in `delete card Two`, replay now stops with `target-ambiguous` once that text is no longer in its place, and the agent runs the step again. An older `e2e` reads the new recordings of such steps as `invalid-entry`, so upgrade every runner that shares the cache.
