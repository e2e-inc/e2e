---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` skipping the cache when a replay check contains a reference such as `#ORD-2024-000123` or a price such as `US$1,299.99/yr`. Cached steps now keep summaries containing these values instead of replacing them with `step passed`.
