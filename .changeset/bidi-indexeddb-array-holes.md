---
'@e2e-dev/bidi': patch
---

A session saved on a `bidi()` target restores an empty slot of an IndexedDB array as `undefined`, as `web()` does. It was restored as `null`, so a record saved as `[, , 'field']` came back as `[null, null, 'field']`.
