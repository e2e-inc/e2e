---
'@e2e-dev/core': patch
---

Fix `agent.waitFor` failing with `MODEL_OUTPUT_INVALID` when the judge answered outside the grammar on the last call its budget or deadline allowed. The condition never held, and the grammar error hid why. The step now fails with `STEP_BUDGET_EXHAUSTED` or `STEP_TIMEOUT` and the last valid judgment, keeping the rejected answer as the cause. A step whose first answer is unusable still fails with `MODEL_OUTPUT_INVALID`.
