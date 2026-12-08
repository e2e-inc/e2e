---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target reads a non-breaking space (U+00A0) in a CSS selector as part of an identifier, as CSS and `@e2e-dev/web` do, so `#tier one` finds `<button id="tier&nbsp;one">`. The engine read it as whitespace, and the selector matched nothing.
