---
'e2e': patch
---

Cap pre-warmed standby workers to the number of discovered test files (except under `fullyParallel`), start none when no files match, and start at most one standby worker when narrowing a run with `--grep`, `--grep-invert`, `--tag`, `--exclude-tag`, `--last-failed`, `--since-last-run`, `--changed-since`, or a `file:line` target.
