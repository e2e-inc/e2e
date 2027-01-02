---
'e2e': patch
---

Avoid resampling system load between sequential test files and skip streaming non-boundary step progress over worker IPC for the non-TTY `list` reporter.
