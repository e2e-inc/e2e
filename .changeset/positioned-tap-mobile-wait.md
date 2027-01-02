---
'@e2e-dev/mobile': patch
'@e2e-dev/mobile-experimental': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` skipping the `transition` wait after the previous action. Positioned taps now wait like a plain `tap()`, refuse controls that become hidden, keep iOS keyboard protection, and fail with `ACTION_FAILED` if the wait runs out of time.
