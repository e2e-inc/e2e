---
'@e2e-dev/mobile-experimental': patch
---

Fix `tap()` on an iOS simulator pressing another control when the target is clipped or covered in landscape, or scrolled out of a box inside a web view. It now taps the part that shows, or fails with `ACTION_FAILED` when none does.
