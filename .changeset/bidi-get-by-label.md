---
'@e2e-dev/bidi': patch
---

`screen.getByLabel` matches a control's labels, as on `@e2e-dev/web`: its `aria-label`, its `aria-labelledby` targets, and its `<label>` elements. It matched every accessible name, so `getByLabel(/foo/)` also found buttons by their text and fields by their placeholder.
