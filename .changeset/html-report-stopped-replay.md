---
'@e2e-dev/html-reporter': patch
---

The HTML report now shows how many actions replayed before `agent.act()` hit its timeout or action limit. Previously it said the model ran even when there were no model calls.
