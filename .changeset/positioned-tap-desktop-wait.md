---
'@e2e-dev/desktop': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` under `physicalInput: true` tapping before an element stops moving. Positioned taps now wait for the element's bounds to stop changing before clicking, failing with `ACTION_FAILED` if movement continues until the timeout or if a moving element without a stable identity matches two or more identical elements.
