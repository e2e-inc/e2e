---
'e2e': patch
---

Fix `e2e run` deleting test files matched by a broad `tests` glob such as `**/*.e2e.ts`. If `output` or `--output` would put a matching test inside `results/`, `sessions/`, or `videos/`, the run stops with `INVALID_CONFIG` before cleanup.
