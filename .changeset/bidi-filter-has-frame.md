---
'@e2e-dev/bidi': patch
---

`filter({ has })` and `filter({ hasNot })` fail with `INVALID_LOCATOR` when the inner locator goes through a frame the filtered locator is not in, as on `@e2e-dev/web`. Such a filter matched nothing, or everything for `hasNot`, without saying why.
