---
'@e2e-dev/browser-run': minor
'@e2e-dev/e2b': patch
'@e2e-dev/kernel': minor
'@e2e-dev/lightpanda': patch
'@e2e-dev/moli': patch
'@e2e-dev/notte': patch
'@e2e-dev/revyl': patch
'@e2e-dev/smol': minor
'@e2e-dev/testmu': patch
---

**Breaking:** Browser providers now require `@e2e-dev/core` 0.27.0 or newer (`>=0.27.0 <1`, shipped with `e2e` 0.27.0) because they import `BrowserProvider` types and engine helpers from `@e2e-dev/core/engine` instead of `@e2e-dev/web` or `e2e/engine`. `@e2e-dev/web` is now an optional peer on `@e2e-dev/browser-run`, `@e2e-dev/kernel`, `@e2e-dev/notte`, and `@e2e-dev/smol` (matching `@e2e-dev/e2b`, `@e2e-dev/revyl`, and `@e2e-dev/testmu`), so projects using `@e2e-dev/web` should list it explicitly while other CDP-based engines and standalone `@e2e-dev/core` hosts can adopt these providers without installing `@e2e-dev/web` or `e2e`.
