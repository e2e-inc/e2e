---
'@e2e-dev/bidi': patch
---

A route handler that throws after its attempt ended no longer fails a step of the next attempt: its error is dropped, as the web engine drops what a handler throws after the cleanup budget.
