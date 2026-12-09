---
'@e2e-dev/bidi': patch
---

`session.save()` and the restore of a saved session work on a page that replaced `window.JSON`, such as `window.JSON = undefined`. The save failed there with `ENGINE_FAILURE`; it now takes `JSON`, `Object`, `Array`, `Map`, and the other core globals it reads as they were before the page's scripts ran, as locators and actions do. A page that replaces `Date`, `BigInt`, or a typed array constructor can still break the save or restore of an IndexedDB value of that type.
