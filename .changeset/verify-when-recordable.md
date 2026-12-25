---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` asking the agent to correct `verify` checks on a step whose recording cannot keep them. A step that took no action, lost its complete screen, or stopped recording at a tool call or a limit now passes on its first verdict instead of spending model calls on a correction, and a custom tool loop keeps its own tools after that verdict. `ctx.recordChecks` returns an empty list in those cases. A check that a complete screen contradicts is still rejected.
