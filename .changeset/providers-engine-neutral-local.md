---
'@e2e-dev/lightpanda': patch
'@e2e-dev/moli': patch
---

The Lightpanda and Moli providers take their types from `e2e/engine` instead of `@e2e-dev/web`, and need `e2e` 0.27.0 or later. `@e2e-dev/web` stays a required peer, since they still run only on `web()`: the `bidi()` engine's chromium-bidi mapper does not drive either browser.
