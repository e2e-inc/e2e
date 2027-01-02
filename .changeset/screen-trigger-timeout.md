---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** `context.waitForScreen()` now applies its `timeout` to the trigger too. A trigger that never finishes fails with `ACTION_FAILED` instead of hanging until the test times out, and the calls it left running are cancelled.

Code left behind by a failed `context.waitForScreen()`, or by an `expect.poll()` read or a `toPass()` attempt that threw or ran out of time, can no longer change the result of the test with `test.fail()`, `expect.soft()` or `test.setTimeout()`. In MCP and `e2e session`, `run_code` now also cancels the calls a timed-out `expect.poll()` or `toPass()` left running.

#### Migration

Calls inside the trigger no longer run past the wait. Raise the wait's `timeout` if the trigger needs longer.

```diff
- await context.waitForScreen(() => pay.tap({ timeout: 20_000 }), { timeout: 5_000 });
+ await context.waitForScreen(() => pay.tap({ timeout: 20_000 }), { timeout: 25_000 });
```
