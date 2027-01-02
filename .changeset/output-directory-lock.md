---
'e2e': patch
---

Fix a second `e2e run` or `e2e explore` deleting the results of a run that is still using the same output directory.

The second run now fails with `RUNNER_BUSY` before it starts anything. Pass `--output <dir>` to run both at once.
