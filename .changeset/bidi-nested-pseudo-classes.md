---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target takes Playwright's pseudo-classes inside `:has()`, `:is()`, `:not()`, and `:where()`, as `@e2e-dev/web` does: `div:has(p:visible)` finds each `div` with a visible `p`, and `div:has(> p:text("Gamma"))` reads the leading `>` from the `div`. Such a selector failed with `INVALID_LOCATOR`.
