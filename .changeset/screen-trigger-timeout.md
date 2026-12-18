---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Fail `context.waitForScreen()` with `ACTION_FAILED` at its deadline, even if its trigger is still running, and ignore late screen listings.

Skip tabs that `context.newScreen()` failed to return when waiting for a trigger to open a screen. A tab the engine cannot close still appears in `context.screens()`.

Keep the original `run_code` error and report `CLEANUP_TIMEOUT` when cleanup exceeds its timeout. Block calls on that session only until cleanup finishes.

#### Migration

Upgrade `@e2e-dev/web` together with `e2e` if you use the web engine with MCP or `e2e session`. Without upgrading `@e2e-dev/web`, a session can stay blocked after a screen trigger times out waiting for a request, response, or download.

Give the click a shorter timeout so it can report its own error first.

```diff
- const popup = await context.waitForScreen(() => pay.tap(), { timeout: 1_000 });
+ const popup = await context.waitForScreen(() => pay.tap({ timeout: 3_000 }), { timeout: 5_000 });
```
