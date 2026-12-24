---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix reads and fills on pages where a `<form>` has a field named after a DOM property, such as `children` or `contains`.
