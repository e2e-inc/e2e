---
'e2e': patch
'@e2e-dev/core': patch
---

Retry infrastructure failures (engine, device, app, and model provider errors) under `retries` instead of only test failures and timeouts.

Applies to the CI default `retries: 1` as well; passing on retry reports the test as `flaky`. Configuration errors (`REPLAY_STALE`, `HOOK_FAILED`, startup failures, worker crashes) still fail on attempt 1, and missing model keys now fail with `MODEL_UNAVAILABLE` (exit 2, not retried) instead of `MODEL_PROVIDER_FAILED`.
