---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.storage.clear()` on iOS simulators emptying preference files outside the app's containers when a symlink is present in `Library/Preferences`.
