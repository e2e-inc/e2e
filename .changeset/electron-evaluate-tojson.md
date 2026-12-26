---
'@e2e-dev/electron': patch
---

Fix `screen.evaluate()` and `app.evaluate()` returning `{}` for a `URL`, `DOMRect`, or other object whose data is in `toJSON`.
