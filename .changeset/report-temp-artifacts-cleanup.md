---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `close()` resolving when the temporary artifacts directory of a `launch()` context, or of a context made with `context.create()`, could not be removed. It now rejects with that failure as an infrastructure `ENGINE_FAILURE`, like other cleanup failures.
