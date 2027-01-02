---
'@e2e-dev/mobile-experimental': patch
---

Fix out-of-bounds Android `screen.swipe()` coordinates reporting the bottom gesture-strip error instead of an out-of-bounds screen error when no prior snapshot was taken.
