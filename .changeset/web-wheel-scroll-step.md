---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Restore the default wheel step for `scrollUntilVisible()` and the agent's `scroll_to` on web to 75% of the container. Touch emulation still scrolls 65% per step.

Engine authors can set `actions.wheelSwipes: true` to use the same [wheel default](https://e2e.com/docs/reference/engine#locator-actions).
