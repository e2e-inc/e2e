---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/electron': patch
---

Fix `filter({ hasText, hasNotText })` and `filter({ has, hasNot })` on `electron()` to match `web()`. `hasText` matches the text an element shows, not an `aria-label`, `alt`, or input value, and a `getByText()` in `has` or `hasNot` also matches the filtered element's own text, so `filter({ has: screen.getByText('Save') })` keeps a button whose text is `Save`.
