---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` tapping before an element stops moving. Positioned taps now wait for the element to stop moving, plus any containing frame on Chromium touch, refuse hidden elements or frames, and fail with `ACTION_FAILED` if movement continues until the timeout.

Also fix iframe scroll retries inside scaled scroll containers such as `transform: scale(1.5)` scrolling by the wrong distance.
