---
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `app.logs` printing a logged `Date` as `{}` and a `Map` or `Set` as `{size: 2}`; a date, map, set, regular expression, or typed array now prints as its description, such as `Map(2)`.
