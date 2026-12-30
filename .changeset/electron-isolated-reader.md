---
'@e2e-dev/electron': patch
---

Fix every Electron locator failing on a page whose scripts declare a global named like a built-in, such as `Map` or `Set`, or whose form or image names shadow a `document` property, such as `title`.

A password field also stays redacted when a page script replaces `Element.prototype.matches`.
