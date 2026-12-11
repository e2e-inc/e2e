---
'e2e': patch
---

Add `e2e run --since-last-run` (and `sinceLastRun` on `run()` / `list()`) to skip tests that already passed against the current git working tree.

```sh
npx e2e run --since-last-run
```

Tracks uncommitted and untracked files in git, rerunning only tests that have not passed until any file changes (cannot be combined with `--changed-since`). Skipped tests are reported under the `since-last-run` filter. See [`--since-last-run`](https://e2e.com/docs/reference/cli#since-last-run).
