---
'@e2e-dev/electron': patch
---

Fix every Electron locator failing on a page whose scripts declare a global named like a built-in, such as `Map` or `Set`, or whose form or image names shadow a `document` property, such as `title`.

A password field also stays redacted when a page script replaces `Element.prototype.matches`.

`focus()`, `press()`, and `selectOption()` on an element whose page defines its own `focus()`, such as a web component that focuses a field inside it, now call that `focus()`.
