---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
---

`@e2e-dev/web` and `@e2e-dev/bidi` build an observation's tree with one implementation in `@e2e-dev/dom`, where each had its own. Nothing a test or a config uses changes.
