---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.tree()` listing the fallback content of an `<iframe>`, `<progress>`, or `<meter>`, which the browser never paints.
