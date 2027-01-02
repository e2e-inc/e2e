---
'@e2e-dev/mobile-experimental': patch
---

Fix `screen.scrollTo()` dragging inside the soft keyboard when the keyboard slides up mid-scroll (such as right after `fill()`), recomputing the swipe region above `keyboardTop` on subsequent passes.
