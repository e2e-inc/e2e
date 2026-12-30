---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `focus()` and `press()` leaving focus where it was on a form that has a control named `focus`, such as `<input name="focus">`.
