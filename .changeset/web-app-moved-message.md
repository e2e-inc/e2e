---
'@e2e-dev/web': patch
---

Say in the error of `web()` without `app` that a target's `app` belongs inside `web()`. A config from 0.26 failed with only "web() needs app.url or app.service", even when its target set `app.url`.
