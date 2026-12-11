---
'@e2e-dev/core': patch
---

Improve the error when passing `schema` to `agent.act` to point to `agent.extract` for structured output.

An extra third argument to `agent.act` is now ignored instead of failing with the pre-0.8 call-shape error.
