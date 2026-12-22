---
'e2e': minor
---

**Breaking:** Rename `configDigest` in `report.json` and `ctrf.json`.

- **`report.json`**: `run.project.configDigest` is now `run.project.digest`.
- **Merged `report.json`**: `configDigest` on each entry in `run.merge.shards` is now `projectDigest`.
- **`ctrf.json`**: `configDigest` in the run's `extra["e2e-inc.e2e"]` is now `projectDigest`.

#### Migration

```diff
- report.run.project.configDigest
+ report.run.project.digest
- report.run.merge.shards[0].configDigest
+ report.run.merge.shards[0].projectDigest
- ctrf.extra['e2e-inc.e2e'].configDigest
+ ctrf.extra['e2e-inc.e2e'].projectDigest
```

`e2e merge-reports` compares this digest to warn about shards with different configs and rejects reports from older versions. What goes into it can change in any release, so don't rely on it in scripts.

See [`e2e merge-reports`](https://e2e.com/docs/reference/cli#e2e-merge-reports).
