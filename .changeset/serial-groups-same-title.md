---
'e2e': patch
---

Fix serial `describe` blocks that share a title in one file running as a single group, so a failure in one no longer skips the other's tests.
