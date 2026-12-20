---
'@e2e-dev/web': patch
---

Fix restoring IndexedDB from `context.storage.get()` on Chromium handing out the keys of deleted records again. An `autoIncrement` store now continues from the same next key it had when it was saved.
