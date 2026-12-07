---
'@e2e-dev/mobile': patch
---

A test's `screen.tapAt`, `screen.doubleTapAt`, and `screen.swipe({ from, to })` now wait out the remaining `transition` budget after the last action, as screen swipes do, so a tap at a point in a modal that is still sliding in lands on the modal. `tap({ position })`, `click({ position })`, and a replayed `tap_at` or `swipe_at` wait too, though they place the point before the wait; a viewport that changed during it fails the action as `LOCATOR_NOT_FOUND`. The wait counts against the action's timeout: one too short for the rest of the budget fails with `ACTION_FAILED` and sends nothing.
