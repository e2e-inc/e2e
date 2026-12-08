---
'@e2e-dev/bidi': patch
---

`session.save()` and the restore of a saved session work on a page that replaced a JavaScript built-in, such as `window.JSON = undefined`. The save failed there with `ENGINE_FAILURE`; it now uses the built-ins as they were before the page's scripts ran, as locators and actions do.
