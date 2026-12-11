---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `context.app`, `context.screen`, and `context.agent` bypassing `test.extend()` overrides.

`context` now exposes the overridden fixtures (`context.app === app`), while fixtures that depend on `context` receive the unwrapped members to avoid cycles and `context.create()` keeps its own fixtures.
