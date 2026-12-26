---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` refusing to record a replay check or summary that quotes a reference such as `#ORD-2024-000123` or a price such as `US$1,299.99/yr` as if it were a credential. Such steps now cache instead of running the model on every run.
