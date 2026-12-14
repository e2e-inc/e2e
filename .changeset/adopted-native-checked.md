---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Fix `toBeChecked()` and `isChecked()` for native checkbox and radio controls moved between documents. Negative checked assertions no longer pass on these checked controls, and observations report their actual checked state.
