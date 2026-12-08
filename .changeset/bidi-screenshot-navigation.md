---
'@e2e-dev/bidi': patch
---

`app.screenshot()` on the bidi engine takes the capture again when a navigation replaces the page during it, as the web engine does, instead of failing with `POLICY_DENIED` or `NODE_STALE`. A page that replaces its document during every capture fails the step with `OPERATION_TIMEOUT`.
