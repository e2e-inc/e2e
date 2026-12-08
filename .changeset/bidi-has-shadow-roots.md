---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target reads `:has()` across open shadow roots, as `@e2e-dev/web` does: `#host:has(button)` matches a host whose open shadow root holds a button. It matched only when the argument held a Playwright pseudo-class such as `:visible`.
