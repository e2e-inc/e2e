---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Refuse every later action of an `agent.act` step once a project tool with `mutates: true`, or a `ctx.budgets.runTool({ mutates: true })` body, throws.

The change may have gone through, so the step fails instead of acting again.

#### Migration

Return failures the agent can recover from instead of throwing them:

```diff
- if (!response.ok) throw new Error('order not found');
+ if (!response.ok) return 'order not found';
```
