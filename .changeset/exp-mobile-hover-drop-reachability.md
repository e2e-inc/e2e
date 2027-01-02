---
'@e2e-dev/mobile-experimental': patch
---

Refuse `locator.hover()` and `locator.dragTo()` drop targets that are off screen, scrolled away, or hidden under the keyboard instead of sending blind pointer events.
