---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `expect` and `locator.waitFor` failing after 0 reads when the first screen read is slower than the timeout.

The first read now gets up to 10 s past the deadline, bounded by the test timeout, and the wait judges what it returns.
