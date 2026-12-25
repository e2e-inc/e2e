---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `createVerdictTool('act', { checks: true })` ending the step uncached when the model sends a `verify` it can't use, such as a check by node id. It now rejects the verdict so the model can send a locator check instead.
