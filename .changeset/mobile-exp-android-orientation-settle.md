---
'@e2e-dev/mobile-experimental': patch
---

Fix `setOrientation()` on Android returning while the screen was still turning.

Reads right after it could miss an element or get a position off the screen, so `expect(locator).toBeVisible()` could fail.
