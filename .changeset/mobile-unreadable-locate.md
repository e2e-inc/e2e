---
'@e2e-dev/mobile': patch
---

Fix `toHaveCount(0)` and `toBeHidden()` passing while the mobile screen can't be read yet, such as during a cold start.

Assertions and locator reads, including `isVisible()`, `isHidden()`, and `count()`, now wait for a readable screen. If it stays unreadable they fail with `ENGINE_FAILURE` and the reason instead of treating the screen as empty.
