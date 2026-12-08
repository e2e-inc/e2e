---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target drops a selector the browser refuses from `:is()` and `:where()`, as CSS does, so `button:is(.ok, :-moz-focusring)` finds the `.ok` button on Chromium, as on `@e2e-dev/web`. The whole locator failed with `INVALID_LOCATOR`. A refused selector in `:not()`, `:has()`, or the top-level list still fails it.
