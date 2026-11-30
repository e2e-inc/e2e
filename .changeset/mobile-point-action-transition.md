---
'@e2e-dev/mobile': patch
---

A test's `screen.tapAt`, `screen.doubleTapAt`, `tap({ position })`, and `screen.swipe({ from, to })`, and a replayed `tap_at`, now wait out the remaining `transition` budget after the last action, as screen swipes do, so a tap at a point in a modal that is still sliding in lands on the modal. The wait counts against the action's timeout: one too short for the rest of the budget fails with `OPERATION_TIMEOUT` and sends nothing.
