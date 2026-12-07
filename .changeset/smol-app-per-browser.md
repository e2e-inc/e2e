---
'@e2e-dev/smol': patch
---

`context.create()` now fails with `UNSUPPORTED_CAPABILITY` on a smol target that sets `app`. Each machine runs its own copy of the app, so a second context would not see what the test's own did.
