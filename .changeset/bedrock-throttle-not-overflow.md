---
'@e2e-dev/core': patch
---

Fix HTTP 429 provider throttles (such as Amazon Bedrock's "Too many tokens") being misclassified as `CONTEXT_OVERFLOW`.

All 429 responses now fail as `MODEL_PROVIDER_FAILED` instead of shrinking `act` history or triggering `ASSERTION_INCONCLUSIVE`.
