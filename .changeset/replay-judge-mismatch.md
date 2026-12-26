---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a cached `agent.act` step recording again on every run when its check quotes text that changes each time, such as a new order number.

After a replay whose recorded result no longer shows, the agent is told which check failed and what the screen shows, so it can save a `pattern` check that holds on the next run. Custom executors read this from `ctx.replayedPrefix.mismatch`.
