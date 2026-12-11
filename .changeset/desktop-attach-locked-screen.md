---
'@e2e-dev/desktop': patch
---

Fix `desktop({ attach: true })` hanging `app.open()` on a locked screen instead of failing immediately with `the screen is locked`.

Reads on a locked screen now fail immediately instead of retrying until timeout, and an attached app has 10 seconds to expose an accessibility-readable window before failing.
