---
"@e2e-dev/core": patch
"@e2e-dev/decision": patch
---

Honor an explicit `agent.assert(..., { vision: false })` over the decision executor's configured `vision: true`. The decision opt-out requires the matching `e2e` release with core's `step.vision` pass-through.
