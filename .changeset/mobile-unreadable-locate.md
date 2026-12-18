---
'@e2e-dev/mobile': patch
---

Fix `toHaveCount(0)` and `toBeHidden()` passing while agent-device cannot read the mobile screen yet. Assertions and immediate locator reads now fail with the unreadable reason (`LOCATOR_NOT_FOUND`, or `ENGINE_FAILURE` when a single capture outlasts the timeout) instead of treating an unreadable screen as empty. `isVisible()`, `isHidden()`, and `count()` wait out the timeout and throw on unreadable screens instead of returning at once.
