---
'e2e': patch
---

Fix `e2e cache clear` stopping at the first file it cannot delete and reporting that the cache could not be read. It now clears the rest, lists the files it left in place, and exits 2.
