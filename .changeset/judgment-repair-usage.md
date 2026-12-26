---
'@e2e-dev/core': patch
---

Fix `agent.assert`, `agent.waitFor`, and `agent.extract` leaving the tokens and cost of a model answer they rejected out of the step's `model` totals. A step that repaired an invalid answer, or failed with `MODEL_OUTPUT_INVALID`, now reports every call it was billed for, and its token accounting stays `provider` when the provider reported usage.
