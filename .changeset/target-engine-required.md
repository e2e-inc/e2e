---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Require `engine` on every config target and remove the target-level `platform` key.

Targets now inherit their platform from their engine (`Engine.platform` and `EngineHandle.platform` are required). Targets without `engine` or with `platform` fail with `INVALID_CONFIG`, and `doctor-v1.schema.json` / `e2e doctor --json` always include `engine`.

#### Migration

```diff
  targets: [{
    name: 'web',
-   platform: 'web',
    engine: web(),
  }]
```

- **API-only projects**: use a minimal `defineEngine()` target ([API testing](https://e2e.com/docs/api-testing#without-a-browser)); `e2e init --engine none` is removed.
- **Custom engines**: declare `platform` on `Engine` and `EngineHandle`.
- **MCP attach**: run the same `e2e` version for `e2e run` and `e2e mcp`.
