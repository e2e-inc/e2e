---
'@e2e-dev/mobile-experimental': patch
---

Speed up taps after a pushed screen on physical iPhones and iPads, and hold `screen.tapAt()` and `screen.swipe({ from, to })` there until a sheet that just came in takes touches, as on iOS simulators.
