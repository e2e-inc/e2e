---
'e2e': patch
'@e2e-dev/core': patch
---

Stop a replayed step that calls a project tool from passing old tool output to later `agent.act` steps. Its recording now keeps no summary and names the tool instead.
