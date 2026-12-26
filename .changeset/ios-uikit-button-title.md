---
"@e2e-dev/mobile": patch
---

Fix `tap()` with any `count`, `doubleTap()`, `longPress()`, and the agent's `tap`, `double_tap`, and `long_press` on an iOS button whose title fills it, such as a default `UIButton` or a swipe action on iOS 18. They failed with `ENGINE_FAILURE`, and now press the title.
