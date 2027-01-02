---
'@e2e-dev/mobile-experimental': patch
---

Fix `fill()`, `clear()`, and `tap()` failing with `ACTION_FAILED` ("something covers the element") on a multiline text field on iOS simulators after it was edited.
