---
'@e2e-dev/dom': patch
'@e2e-dev/bidi': patch
---

`@e2e-dev/bidi` reads a page with the reader in `@e2e-dev/dom`, the one `@e2e-dev/web` uses, and no longer carries a copy of it. Nothing a test or a config uses changes.
