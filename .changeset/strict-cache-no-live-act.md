---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Stop `agent.act` from falling back to live model calls under `cache.strict` / `--strict-cache`; missing or unusable recordings now fail with `REPLAY_MISSING` (exit 2, no retry).

Applies when a step has no recording, a `gap`/`truncated` recording, an unreadable store, or an executor with `cache: 'off'`. Partial replays report `step.cache.mode: 'missed'`, and strict mode with cache off fails with `INVALID_CONFIG` (except `--no-cache` overriding config). `agent.assert`, `agent.waitFor`, `agent.extract`, `e2e explore`, and `e2e mcp` still call models.

#### Migration

Record every `agent.act` step before running with `--strict-cache`, or tag live-only tests and run them without `--strict-cache`.
