---
'@e2e-dev/decision': patch
---

Fix `decisionExecutor()` steps that passed without saving a replay recording because the model picked text already on screen, or text the runner rejected as proof.

A screen with no elements or text no longer confirms a step unless `vision: true` supplies a screenshot. A passed step's summary now names the result text and the actions taken instead of scores.
