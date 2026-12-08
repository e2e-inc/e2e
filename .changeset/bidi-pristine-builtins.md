---
'@e2e-dev/bidi': patch
---

Locators and actions work on a page that replaces a JavaScript built-in, such as `window.Map = 1` or `window.Event = null`. A preload script keeps the built-ins as they were before the page's scripts ran, and the engine's page code reads those. Before, a locate on such a page failed, and `selectOption` dispatched no events.
