---
"@e2e-dev/web": patch
---

Fix `context.setNetwork('offline')` on Chromium leaving `SharedWorker` requests online. On Chromium, `context.route()` handlers now also receive requests from shared workers.
