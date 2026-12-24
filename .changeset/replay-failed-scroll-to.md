---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` saving a recording that cannot replay when the agent's `scroll_to` scrolled to other content without finding its text. The step is now reported as not saved with the reason, where later runs used to wait on the broken replay and then hand the step to the agent.
