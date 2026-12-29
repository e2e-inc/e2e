---
'@e2e-dev/mobile': patch
---

Fix `doubleTap()` and `screen.doubleTapAt()` on Android sending their two presses under 40 ms apart, which Android does not count as a double tap. The presses now land about 100 ms apart.
