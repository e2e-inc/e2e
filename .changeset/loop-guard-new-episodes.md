---
'@e2e-dev/core': patch
---

Fix `agent.act()` skipping the loop warning for a later repetition or short cycle in the same step. Each new episode is warned even when its tool names and repetition count match an earlier warning.
