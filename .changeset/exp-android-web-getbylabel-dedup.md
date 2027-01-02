---
'@e2e-dev/mobile-experimental': patch
---

Prefer the associated form control over a same-named `<label>` (`group` or `text`) node when resolving `getByLabel()` inside an Android WebView/Chrome page so `getByLabel('Email').fill(...)` no longer fails with `LOCATOR_AMBIGUOUS`.
