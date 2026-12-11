---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': minor
---

**Breaking:** Remove the `swipe` project tool from `mobileTools()` in favor of the built-in replayable `swipe_at` action.

Because `swipe` was a project tool, every step using it recorded a `gap` and called the model on every run (or failed with `REPLAY_MISSING` under `cache.strict`). `swipe_at` records as `swipeAt`, replays without model calls, reports `swipeAt` in `onAction`, exposes `actions.swipeAt(from, to)` to executors, and emits `screen.swipe({ from, to })` in `e2e mcp`.

#### Migration

- Re-record any cached step containing a `tool swipe` gap with a `read-write` run.
- `@e2e-dev/mobile` now requires `@e2e-dev/core` and `e2e` 0.27.0+.
