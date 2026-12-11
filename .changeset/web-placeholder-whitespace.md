---
'@e2e-dev/web': patch
---

Normalize whitespace when matching string arguments in `getByPlaceholder` on `web()` targets, matching `getByLabel` and other engines.

`getByPlaceholder('Search products')` now matches `placeholder="Search  products"`, `{ exact: false }` uses Unicode `iu` case folding, and `RegExp` patterns still match the raw attribute. See [getByPlaceholder](https://e2e.com/docs/reference/screen#getbyplaceholder).
