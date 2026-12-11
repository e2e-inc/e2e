---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `test.extend<{}, {}, typeof config>()` typing `context` as available in `beforeAll`, `afterAll`, and worker fixtures on stateful engines like `mobile()`.

`context` is a test-scoped fixture on every engine, so those hooks now fail at type-check time instead of collection time.
