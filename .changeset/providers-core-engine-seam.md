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

Import `BrowserProvider` types and `releaseEach` from `e2e/engine` instead of `@e2e-dev/web`, and mark `@e2e-dev/web` as an optional peer on `@e2e-dev/browser-run`, `@e2e-dev/kernel`, `@e2e-dev/notte`, and `@e2e-dev/smol` (matching `@e2e-dev/e2b`, `@e2e-dev/revyl`, and `@e2e-dev/testmu`) so other CDP-based engines can adopt these providers without installing `@e2e-dev/web`.
