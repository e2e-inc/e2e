---
'@e2e-dev/dom': patch
'@e2e-dev/electron': patch
---

Speed up locator actions and assertions in `@e2e-dev/electron`. On Linux, the engine now passes `--disable-frame-rate-limit` on every launch to prevent mouse input delays in hidden windows under Xvfb.
