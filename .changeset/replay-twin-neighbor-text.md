---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` replay pressing the wrong one of several controls with the same name after they change order, such as the `Delete` button of another card.

When the step names a text next to the control, as in `delete card Two`, the recording lists it under `after` or `before` on the target. Replay then stops with `target-ambiguous` once that text is no longer next to the control, and the agent runs the step again.
