---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` replay pressing the wrong one of several controls with the same name after they change order, such as the `Delete` button of another card.

When the step names a text next to the control, as in `delete card Two`, the recording lists the labels from that text to the control under `after` or `before` on the target. Replay then stops with `target-ambiguous` once they no longer match, and the agent runs the step again. An older `e2e` reads such a recording as `invalid-entry`, so upgrade every runner that shares the cache.
