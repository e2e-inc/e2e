---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Fail `context.waitForScreen()` with `ACTION_FAILED` at its deadline, even if its trigger is still running, and ignore late screen listings.

The trigger form of `context.waitForScreen()` skips tabs that `context.newScreen()` is still opening, and tabs it failed to return after the engine reported their ID. If navigation fails and the engine cannot close a tab, `context.screens()` still lists that tab.

Keep the original `run_code` error and report `CLEANUP_TIMEOUT` when cleanup exceeds its timeout. Block calls on that session only until cleanup finishes.

#### Migration

While a concurrent `context.newScreen()` call is opening a tab, the trigger wait can delay selecting a popup it cannot distinguish from that tab, time out, or select a later tab. To select a specific popup, use a `title` or `url` matcher.

Upgrade `@e2e-dev/web` together with `e2e` if you use the web engine with MCP or `e2e session`. Without upgrading `@e2e-dev/web`, a session can stay blocked after a screen trigger times out waiting for a request, response, or download.

Give the click a shorter timeout so it can report its own error first.

```diff
- const popup = await context.waitForScreen(() => pay.tap(), { timeout: 1_000 });
+ const popup = await context.waitForScreen(() => pay.tap({ timeout: 3_000 }), { timeout: 5_000 });
```
