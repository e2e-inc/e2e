---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/bidi': patch
---

Fix `app.open()` on the BiDi engine leaving the first tab open when it timed out before the call was aborted, and add `CallBudget.signal`, which aborts once the call is cancelled or its budget ran out.
