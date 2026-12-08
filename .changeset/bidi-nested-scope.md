---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target finds the element a part searches from for a `:scope` inside `:is()` or `:where()`, as `@e2e-dev/web` does: `#wrapper >> :is(:scope)` finds `#wrapper`. It found nothing.
