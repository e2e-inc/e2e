---
e2e: patch
'@e2e-dev/core': patch
---

Stop counting a judgment as a model call when it exceeds `maxInputTokens` and e2e rejects it before sending a request.
