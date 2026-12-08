---
'@e2e-dev/kernel': patch
'@e2e-dev/notte': patch
'@e2e-dev/browser-run': patch
'@e2e-dev/smol': patch
'@e2e-dev/testmu': patch
'@e2e-dev/revyl': patch
'@e2e-dev/e2b': patch
---

The hosted browser providers take their types from `e2e/engine` instead of `@e2e-dev/web`, and `@e2e-dev/web` is an optional peer, so the same provider works with `bidi({ browser })` from `@e2e-dev/bidi` without `@e2e-dev/web` installed. They need `e2e` 0.27.0 or later.
