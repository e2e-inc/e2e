---
'@e2e-dev/desktop': patch
---

Fix `fill()` on macOS numeric sliders failing with `ACTION_FAILED` when the app stores the value with 32-bit floating-point precision.

Decimal values such as `"0.6"` now verify within single-precision floating-point tolerance while clamped or rejected writes still fail.
