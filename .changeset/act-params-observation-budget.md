---
'@e2e-dev/core': patch
---

Fix `agent.act` and exploratory `agent.assert` exceeding `maxInputTokens` when given large `params`.

Dense screens are now trimmed against the size of both the step's `params` and its instruction.
