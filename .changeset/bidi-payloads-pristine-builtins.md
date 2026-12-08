---
'@e2e-dev/bidi': patch
---

`setInputFiles` with in-memory files works on a page that replaced a built-in such as `window.Event`, as the bidi engine's locators and other actions do. Before, it failed with `ENGINE_FAILURE` ("Event is not a constructor"). Each file's `lastModified` is now the time the browser builds it, as on `@e2e-dev/web`, rather than the page's `Date.now()`.
