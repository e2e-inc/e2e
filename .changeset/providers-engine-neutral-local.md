---
'@e2e-dev/lightpanda': patch
'@e2e-dev/moli': patch
---

The Lightpanda and Moli providers take their types from `e2e/engine` instead of `@e2e-dev/web`, and `@e2e-dev/web` is an optional peer, as for the hosted browser providers. They need `e2e` 0.27.0 or later. They still run only on `web()`: the `bidi()` engine's chromium-bidi mapper does not drive either browser.
