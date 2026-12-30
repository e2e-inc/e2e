---
e2e: patch
'@e2e-dev/core': patch
---

Stop counting a model call when no request is sent: a judgment that exceeds `maxInputTokens`, or an agent step or judgment whose model has no API key.
