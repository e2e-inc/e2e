---
'e2e': patch
'@e2e-dev/core': patch
---

Show why a passing step was not saved: the run summary lists each such step and its reason under the `Cache` row, up to ten.

Recordings that are `truncated` or stop at a `gap` no longer count as saved. The `Cache` row counts them as `never replay in full`, `step.cache.write` in `report.json` is `gap` or `truncated` for them, and `e2e cache ls` marks them `(gap)` or `(truncated)`.
