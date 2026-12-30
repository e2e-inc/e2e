---
'e2e': patch
'@e2e-dev/core': patch
---

Fix cached `agent.act` replays failing to switch or close a tab when the app opens the tab a moment after the recorded action. Replay now waits for the tab to open, as it waits for a recorded control.
