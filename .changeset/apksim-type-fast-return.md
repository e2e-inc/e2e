---
'@e2e-dev/mobile-experimental': patch
---

Speed up `screen.keyboard.type()` on `apksim:` devices by removing a redundant readback wait of up to 1 second, and return immediately on empty text.
