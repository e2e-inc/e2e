---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Change `step.cache.write` in `report.json` to `gap` or `truncated`, instead of `saved` or `kept`, for a recording that stops at a gap or is truncated. The run summary counts these steps as `never replay in full` on the `Cache` row, and `e2e cache ls` marks them `(gap)` or `(truncated)`.

The summary also lists each passing step that left no full recording under the `Cache` row with its reason, up to ten. A step that recorded nothing because the engine cut off the accessibility tree now reports `no-change`.

#### Migration

Handle the two new values wherever you read `step.cache.write`, and merge shard reports with the e2e version that wrote them:

```diff
- const stored = write === 'saved' || write === 'kept';
+ const stored = write === 'saved' || write === 'kept' || write === 'gap' || write === 'truncated';
```
