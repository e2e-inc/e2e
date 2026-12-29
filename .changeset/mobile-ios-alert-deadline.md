---
'@e2e-dev/mobile': patch
---

Fix `context.alert()` and the agent's `alert` tool on iOS failing with `ENGINE_FAILURE` after the button was pressed and the alert closed. On a busy machine the driver ran out of time confirming the press; the engine now checks that no alert is left.
