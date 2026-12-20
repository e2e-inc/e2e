---
'@e2e-dev/web': patch
---

Fix `context.clock` on Chromium letting `clearTimeout` or `clearInterval` cancel an animation frame or idle callback, which a browser and Playwright's clock keep scheduled. Each clear function now cancels only its own kind, and timeouts and intervals still clear each other.
