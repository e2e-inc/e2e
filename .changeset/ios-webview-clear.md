---
'@e2e-dev/mobile-experimental': patch
---

Fix `clear()` and `fill()` failing to erase the previous value of a WebView field on the iOS 27 simulator, including when replacing a password or pasting text.
