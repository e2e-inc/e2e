---
'e2e': patch
---

Add `attempt-started` and `attempt-finished` reporter events to bracket each test attempt and retry.

An attempt whose worker crashed or whose `beforeAll`/`beforeEach` hook failed ends with `test-finished` alone. A second Ctrl-C now gives `reportFiles` and non-interactive `onRunFinished` hooks 5 seconds to flush instead of aborting immediately.
