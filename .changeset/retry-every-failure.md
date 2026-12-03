---
'e2e': patch
'@e2e-dev/core': patch
---

`retries` now covers infrastructure failures, not only test failures and timeouts: a test that hits an engine, device, app, or model provider error during an attempt (a daemon timeout, a session that failed to open) runs again and is reported `flaky` when a later attempt passes. This applies to the CI default of `retries: 1` too. Configuration failures such as `REPLAY_STALE` still fail on the first attempt, as do an engine that could not start on its worker, a `HOOK_FAILED` suite hook failure, and a crashed worker.
