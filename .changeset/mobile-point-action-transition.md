---
'@e2e-dev/mobile': patch
---

A test's `screen.tapAt`, `screen.doubleTapAt`, and `screen.swipe({ from, to })` now wait out the remaining `transition` budget after the last action, as screen swipes do, so a tap at a point in a modal that is still sliding in lands on the modal.
