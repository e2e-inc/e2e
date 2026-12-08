---
'@e2e-dev/bidi': patch
---

A `browser.locator` selector on a `bidi()` target answers `nth()` and `all()` in the order Playwright finds its matches, as on `@e2e-dev/web`: with nested `.row` elements, `browser.locator('.row >> > .price').nth(1)` is the second price of the outer row, as `>> nth=1` already was. It picked by document order.
