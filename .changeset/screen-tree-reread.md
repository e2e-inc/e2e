---
'@e2e-dev/core': patch
---

`screen.tree()` and `screen.debug()` read again, within their timeout, when the engine says a read is to be taken again.
