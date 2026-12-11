---
'@e2e-dev/bidi': patch
---

Add Playwright selector engine syntax (`>>` chains, `text=`, `nth=`, `visible=`, `id=`, `:has-text()`, `:text()`, `:text-is()`, `:text-matches()`, `:visible`, `:scope`, and shadow-crossing CSS combinators), `screen.locator(selector, { within })`, `getByRole`/`getByLabel` and `filter()` parity with `@e2e-dev/web`, pristine built-in capture in preload scripts, unlimited element reads for `locate`, and a Chrome AX cross-check suite.
