---
'@e2e-dev/mobile-experimental': patch
---

Fix `tap()` and `fill()` on an iOS simulator in landscape pressing a keyboard key when the software keyboard covers the target. They now fail with `ACTION_FAILED`, and controls beside the keyboard can be tapped again.
