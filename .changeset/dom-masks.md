---
'@e2e-dev/dom': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

`@e2e-dev/electron` and `@e2e-dev/bidi` mask a screenshot with one implementation in `@e2e-dev/dom`, which `@e2e-dev/electron` now depends on at an exact version. On an `electron()` target a masked screenshot hides the text caret inside a shadow root that resets inherited styles, as it already did on `bidi()`.
