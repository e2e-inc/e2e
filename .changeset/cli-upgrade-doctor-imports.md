---
'e2e': patch
---

Cut `e2e upgrade` and `e2e doctor` startup cost by removing `yaml`, `zod`, and test-collection imports from their module graphs.
