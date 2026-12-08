---
'e2e': patch
---

`run()` from `e2e/runner` takes every selection option `list()` takes: `targets`, `tags`, `tagMode`, `excludeTags`, `grep`, `grepInvert`, `lastFailed`, `shard`, `passWithNoTests`, `output`, and `env`, as the matching `e2e run` flags.
