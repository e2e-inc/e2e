---
'@e2e-dev/bidi': patch
---

`browser.reload()`, `back()`, and `forward()` take `ActionOptions`, as on `@e2e-dev/web`, so a helper typed against web's `Browser` passes its options unchanged.
