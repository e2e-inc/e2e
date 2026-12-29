---
'@e2e-dev/mobile': patch
---

Fix `context.alert()` and the agent's `alert` tool on Android missing a permission sheet that is still sliding in. They now wait for the alert to show and hold still for 750 ms before tapping its button.
