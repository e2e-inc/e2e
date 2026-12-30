---
'@e2e-dev/acp': minor
'@e2e-dev/decision': minor
---

**Breaking:** Stop recording the steps of `decisionExecutor()` and of coding agents such as `claudeCode()` and `codex()` in the replay cache.

These executors act through tools instead of code, so their steps call the model on every run.

#### Migration

Run suites that need `--strict-cache` with the built-in agent, or leave these steps out of the strict run:

```diff
- npx e2e run --strict-cache
+ npx e2e run
```
