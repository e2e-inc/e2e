---
'@e2e-dev/browser-run': patch
'@e2e-dev/e2b': patch
'@e2e-dev/kernel': patch
'@e2e-dev/lightpanda': patch
'@e2e-dev/moli': patch
'@e2e-dev/notte': patch
'@e2e-dev/revyl': patch
'@e2e-dev/smol': patch
'@e2e-dev/testmu': patch
---

Import `BrowserProvider` types and `releaseEach` from `e2e/engine` instead of `@e2e-dev/web`, and mark `@e2e-dev/web` as an optional peer on the hosted Chromium browser providers (`@e2e-dev/browser-run`, `@e2e-dev/e2b`, `@e2e-dev/kernel`, `@e2e-dev/notte`, `@e2e-dev/revyl`, `@e2e-dev/smol`, `@e2e-dev/testmu`) so `@e2e-dev/bidi` targets can use them without installing `@e2e-dev/web`.
