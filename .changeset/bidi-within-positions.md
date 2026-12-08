---
'@e2e-dev/bidi': patch
---

`browser.locator(selector, { within })` on a `bidi()` target positions the selector among the matches of every `within` match, as `@e2e-dev/web` does: `.price >> nth=0` within three rows is the first price of all rows, one element, not one per row. The matches also keep Playwright's order, the first `within` match's then the new ones under the next, where the engine sorted them into document order.
