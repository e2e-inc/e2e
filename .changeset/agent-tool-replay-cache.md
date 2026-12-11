---
"e2e": patch
"@e2e-dev/core": patch
"@e2e-dev/acp": patch
---

Re-run read-only project tools during cached `agent.act` replay instead of skipping them.

Replay continues only when each tool returns the same result as recorded. If a tool returns different data, throws, returns uncacheable output, or touches a secret, replay hands off to the agent (or fails with `REPLAY_MISSING` under `--strict-cache`) and updates the entry on a confirmed `read-write` pass. Existing recordings keep skipping read-only tools until cleared (`npx e2e cache clear`) and re-recorded.

- **Custom executors and ACP**: `createProjectTools(ctx, ctx.step.tools ?? {})` replays read-only per-call tools and exposes trimmed replayed outputs on `ctx.replayedPrefix.replayedActions`.
- **Gap and handoff handling**: recording stops at the first gap, and unconfirmed first-action replays warn and hand off instead of failing as a miss.
- **Numeric secret redaction**: numbers in tool results matching a configured secret (such as `{ code: 482910 }` for secret `"482910"`) are redacted before reaching models or ACP agents.

See [Cached runs](https://e2e.com/docs/tools#cached-runs).
