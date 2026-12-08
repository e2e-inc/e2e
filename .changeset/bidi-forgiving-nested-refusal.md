---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target drops a branch of `:is()` or `:where()` whose nested `:not()` or `:has()` holds a selector the browser refuses, so `button:is(#target, :not(:-moz-focusring))` finds `#target` on Chromium, as on `@e2e-dev/web`. The whole locator failed with `INVALID_LOCATOR`. A syntax error inside `:is()`, such as the empty selector in `:is(.a,,.b)`, still fails it.
