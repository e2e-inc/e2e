---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `createVerdictTool('act', { checks: true })` asking the model for checks by node id, which it has no screen to resolve. Its `verify` now asks for locator checks, and a `verify` it can't use is rejected so the model can correct it instead of ending the step uncached.
