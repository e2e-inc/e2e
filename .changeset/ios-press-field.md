---
'@e2e-dev/mobile-experimental': patch
---

Fix `locator.press()` on iOS so pressing a key on a button or other non-field fails with `UNSUPPORTED_CAPABILITY` instead of sending the key to another field.
