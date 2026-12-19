---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` keeping a cached recording after its replay hit the step's `maxSteps` budget or timeout. The recording is now evicted, so the next run hands the step to the agent instead of failing the same replay again.
