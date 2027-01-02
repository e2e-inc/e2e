---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.alert('accept')` pressing a button that declines, such as "No thanks" or "Never", on iOS.

When an alert shows a button that declines and it is unclear which other button accepts, the call now fails with `ACTION_FAILED` and presses nothing. Tap the button by its label instead.
