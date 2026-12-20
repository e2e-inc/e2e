---
'@e2e-dev/web': patch
---

Fix `context.storage.get()` on Chromium dropping a `localStorage` entry whose key is a `Storage` member name, such as `length` or `key`.
