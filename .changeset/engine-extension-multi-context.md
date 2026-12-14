---
'@e2e-dev/core': patch
'e2e': patch
---

Preserve the engine's context type when calling `context.create()` in a test.

A single-context engine can declare `EngineExtensionOf<MyContext, false>` so `createTest(config)` and `test.extend<{}, {}, typeof config>()` omit `context.create()` from the test fixture.

See [engine extensions](https://e2e.com/docs/reference/engine#extensions).
