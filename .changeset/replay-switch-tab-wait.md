---
'e2e': patch
'@e2e-dev/core': patch
---

Fix cached `agent.act` replays failing on a tab switch when the app opens the tab a moment after the recorded action. Replay now waits for the tab to open, as it waits for a recorded control.
