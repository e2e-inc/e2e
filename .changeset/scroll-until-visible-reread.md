---
'e2e': patch
'@e2e-dev/core': patch
---

Recheck the target in `screen.scrollUntilVisible()` and `locator.scrollUntilVisible()` when the scroll had to wait for its container to appear. If the target is already visible at that check, skip the swipe.
