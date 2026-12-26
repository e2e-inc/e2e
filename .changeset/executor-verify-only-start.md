---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `ctx.recordChecks` in a custom `StepExecutor` turning on `ctx.verifyOnly` on every call. Only a proposal rejected after the step has acted does that now.

An action in a verify-only step throws a `POLICY_DENIED` the executor can catch, instead of failing the step even when caught.
