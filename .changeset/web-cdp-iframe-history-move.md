---
'@e2e-dev/web': patch
---

Fix `screen.back()` and `screen.forward()` in Chromium failing with `ACTION_FAILED` after the timeout when the history entry belongs to an iframe. They now resolve once the iframe has loaded its previous or next page.
