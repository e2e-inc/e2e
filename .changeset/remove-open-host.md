---
'e2e': minor
---

**Breaking:** Removed `openHost` and its types (`E2EHost`, `E2ESession`, `OpenHostOptions`, `OpenSessionOptions`, `StepRecord`) from `e2e/runner`. Use `launch()` from `@e2e-dev/core` and `createAgent()` from `@e2e-dev/core/agent` to drive e2e engines and agents from Playwright Test, Vitest, Jest, or another harness; see the `@e2e-dev/core` guide for worker and test fixture examples.
