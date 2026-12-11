---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Remove `openHost` and its types (`E2EHost`, `E2ESession`, `OpenHostOptions`, `OpenSessionOptions`, `StepRecord`) from `e2e/runner`.

#### Migration

Use `launch()` from `@e2e-dev/core` and `createAgent()` from `@e2e-dev/core/agent` instead (see the `@e2e-dev/core` guide for worker and test fixture examples).

- `launch()` sessions no longer expire after 24.9 days (`2147483647` ms); `launch({ timeout })` bounds each operation.
- Agent call timeouts above `2147483647` ms now fail with `INVALID_ARGUMENT`.
