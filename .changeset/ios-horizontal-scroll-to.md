---
'@e2e-dev/mobile-experimental': patch
---

Fix `scrollTo('left')` and `scrollTo('right')` on a horizontal iOS list. Scrolling left no longer swipes back to the previous screen, and scrolling right no longer fails with `ACTION_FAILED` when the list already rests at its end.
