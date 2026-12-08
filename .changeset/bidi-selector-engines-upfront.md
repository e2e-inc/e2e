---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target checks the engine of every part of a selector, nested ones included, and parses each CSS part before it searches the page, as `@e2e-dev/web` does. A layout selector such as `left-of=` now fails with `UNSUPPORTED_CAPABILITY` and a malformed or unknown part with `INVALID_LOCATOR` also when a part before it matches nothing, so `expect(browser.locator('.absent >> left-of=div')).toHaveCount(0)` fails instead of passing.
