---
'e2e': patch
'@e2e-dev/core': patch
---

Add the optional `count(expression, call)` session handle method, which answers `locator.count()` and `expect(locator).toHaveCount()` without reading each match. Without it the harness counts what `locate` returns.

See [EngineSessionHandle](https://e2e.com/docs/reference/engine#enginesessionhandle).
