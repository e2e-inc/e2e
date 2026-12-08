---
'@e2e-dev/bidi': patch
---

A `bidi()` target takes `initScripts`, and its `browser` fixture has `addInitScript`, with `@e2e-dev/web`'s signatures: source, a `{ path }`, or a function with one JSON argument, run before the page's own scripts in every tab and frame of the attempt, and again after `app.clearState()`.
