---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target reads a CSS hex escape with the whitespace that ends it, so `#\31 23`, which `CSS.escape('123')` gives for an id that starts with a digit, finds that element. It failed with `INVALID_LOCATOR`. The quoted argument of a text pseudo-class decodes the same escapes, so `p:has-text("\68 ello")` finds `<p>hello</p>`.
