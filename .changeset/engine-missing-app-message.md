---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
---

Fix the `INVALID_CONFIG` message from `web()`, `mobile()`, `desktop()`, and `electron()` to show where `app` belongs when it is missing. It now includes an example and tells you to move `app` into the engine call if `app` is set in the target. If you pass `app.command` to `web()`, the error also shows how to move it into `services`.
