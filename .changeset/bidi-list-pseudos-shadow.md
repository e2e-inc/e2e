---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target walks the combinators inside `:is()`, `:not()`, and `:where()` across open shadow roots, as `@e2e-dev/web` does: `x-wrap :not(section button)` no longer matches a button in the open shadow root of an `<x-wrap>` inside a `<section>`. The browser's own CSS evaluated them unless they held a Playwright pseudo-class, and its ancestor walk stops at a shadow root.
