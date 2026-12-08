---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target drops a CSS comment, as `@e2e-dev/web` does, so `div/* note */.box` and `section /* comment */ > span` find their elements. The whitespace inside a comment read as a descendant combinator, and both failed with `INVALID_LOCATOR`. A comment inside a quoted string is still text.
