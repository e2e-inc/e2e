---
'@e2e-dev/bidi': patch
---

`browser.locator` reads Playwright's selector syntax, as on `@e2e-dev/web`: `>>` chains, `text=`, `nth=`, `visible=`, `id=`, the `:has-text()`, `:text()`, `:text-is()`, `:text-matches()`, and `:visible` pseudo-classes, and CSS combinators that cross into open shadow roots (`host > .inside`). Before, only plain CSS and XPath worked, and a CSS selector also matched inside closed shadow roots, which `@e2e-dev/web` never searches. A selector the page cannot parse fails with `INVALID_LOCATOR`, and one the engine does not implement, such as `left-of=`, with `UNSUPPORTED_CAPABILITY`.
