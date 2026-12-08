---
'@e2e-dev/bidi': patch
---

`session.save()` on a `bidi()` target saves an IndexedDB database whose name is the empty string, and a restore replaces one. The save failed with `ENGINE_FAILURE` on a page that had opened `indexedDB.open('')`.
