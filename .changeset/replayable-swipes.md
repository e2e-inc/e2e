---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': minor
---

**Breaking:** Remove the `swipe` tool from `mobileTools()`. The built-in agent swipes with `screen.swipe({ from, to })` in its code, and agents with one tool per action get `swipe_at`.

Swipes now replay without model calls, and `onAction` reports them as `swipeAt`.

#### Migration

`@e2e-dev/mobile` now requires `@e2e-dev/core` and `e2e` 0.27.0+.
