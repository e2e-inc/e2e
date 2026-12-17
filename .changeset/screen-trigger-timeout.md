---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Fail `context.waitForScreen()` with `ACTION_FAILED` at its deadline, even if its trigger is still running, and ignore late screen listings.

Keep the original `run_code` error and report `CLEANUP_TIMEOUT` when cleanup exceeds its timeout. Block calls on that session only until cleanup finishes.

#### Migration

Give the click a shorter timeout so it can report its own error first.

```diff
- const popup = await context.waitForScreen(() => pay.tap(), { timeout: 1_000 });
+ const popup = await context.waitForScreen(() => pay.tap({ timeout: 3_000 }), { timeout: 5_000 });
```
