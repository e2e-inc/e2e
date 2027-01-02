---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `focus()` and `press()` failing with "this.matches is not a function" on an element that defines its own `focus()` and also has a `matches` property that is not the DOM method.
