---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Fail agent steps with `REPLAY_MISSING` (exit 2) instead of calling a model when a recording is missing or unusable under `cache.strict` / `--strict-cache`.

Calls that are never recorded fail too: `agent.assert`, `agent.waitFor`, and `agent.extract` with `vision`. `e2e explore` and `e2e mcp` still call models.

#### Migration

Record the steps before running with `--strict-cache`, replace `agent.assert` with an `expect` (or `agent.extract` and an `expect`), replace `agent.waitFor` with `locator.waitFor()` or an `expect`, and run tests that need a model without it.
