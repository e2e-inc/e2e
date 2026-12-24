---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` failing on replay when an unexpected alert, such as a toast, appears between two recorded actions. The agent now finishes the remaining actions and the recording is kept, where the step used to fail without running them.
