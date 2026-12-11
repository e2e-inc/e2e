---
'@e2e-dev/mobile': patch
'@e2e-dev/e2b': patch
'@e2e-dev/limrun': patch
'@e2e-dev/revyl': patch
'@e2e-dev/testmu': patch
---

Bump `agent-device`, `@agent-device/revyl`, and `@agent-device/testmu` to 0.21.48.

On iOS simulators, taps and field clears now dispatch native touchscreen and keyboard events with no XCTest fallback; a simulator that has lost input services fails with `UNSUPPORTED_CAPABILITY` and a hint to restart. `@e2e-dev/e2b`, `@e2e-dev/limrun`, `@e2e-dev/revyl`, and `@e2e-dev/testmu` now require `@e2e-dev/mobile` 0.14.0+.
