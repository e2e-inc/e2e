---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a secret provider's value reaching the model, the replay cache, and the report as plain text when a later test in the same worker shows it. The last value each provider returned now stays redacted for the rest of the worker's tests.
