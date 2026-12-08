---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target refuses an unquoted argument to `:has-text()`, `:text()`, `:text-is()`, and `:text-matches()` with `INVALID_LOCATOR`, as `@e2e-dev/web` does. `p:has-text(/hel+o/i)` matched nothing, and `p:has-text(hello)` matched as if quoted. Quote the text, or use `p:text-matches("hel+o", "i")` for a regular expression.
