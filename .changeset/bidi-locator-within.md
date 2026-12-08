---
'@e2e-dev/bidi': patch
---

`browser.locator(selector, { within })` runs the selector inside the matches of another locator, as on `@e2e-dev/web`. Before, the engine dropped `within` and searched the whole page. `locator()` on a frame locator refuses options with `INVALID_LOCATOR`, as on `@e2e-dev/web`.
