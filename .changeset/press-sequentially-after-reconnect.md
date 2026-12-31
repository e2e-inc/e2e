---
'@e2e-dev/web': patch
---

Fix `pressSequentially()` failing with `LOCATOR_NOT_FOUND` ("node became stale") after a CDP reconnect until the next screen observation. It focuses its own field, so it now types right away.
