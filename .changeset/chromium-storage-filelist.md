---
'@e2e-dev/web': patch
---

Fix `context.storage.get()` and `set()` on Chromium restoring an IndexedDB `FileList` as a plain object. It now comes back as a `FileList` that can be assigned to `input.files`.
