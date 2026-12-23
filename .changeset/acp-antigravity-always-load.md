---
'@e2e-dev/acp': patch
---

Fix `antigravity()` failing every `agent.act` step with `POLICY_DENIED` on Antigravity CLI 1.5.26 and later. Step tools now load with their schemas, so the agent can call them without reading tool files first.
