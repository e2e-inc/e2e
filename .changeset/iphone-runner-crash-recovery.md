---
'@e2e-dev/mobile-experimental': patch
---

Fix recovery when the test runner on an iPhone or iPad ends in the middle of a test.

The app that was on screen comes back, also when it is not the one the test opened. A recording that was lost with the runner now fails at once with `ENGINE_FAILURE` instead of `INVALID_ARGUMENT`, and closing the session no longer starts a new runner.
