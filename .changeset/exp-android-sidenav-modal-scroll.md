---
'@e2e-dev/mobile-experimental': patch
---

Ignore foreign side-edge navigation bar windows (left/right 20% strips in landscape 3-button navigation) when finding a modal dialog in `screen.scrollTo()` and `screen.swipe()` so landscape dialog swipes stay inside the dialog bounds.
