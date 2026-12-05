---
'e2e': patch
---

New `attempt-started` and `attempt-finished` events bracket each attempt of an ordinary or setup test, so a reporter sees a retry as it happens. A second Ctrl-C now leaves a reporter's `onRunFinished` 5 seconds to report how the run ended, where it used to be abandoned at once.
