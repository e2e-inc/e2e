---
'e2e': patch
---

Speed up `e2e run` on large suites by creating each test's and attempt's directory under `results/` when its first file is written, not when the test starts.
