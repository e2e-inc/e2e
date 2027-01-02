---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Refuse every later action of an `agent.act` step once a project tool with `mutates: true`, or a `ctx.budgets.runTool({ mutates: true })` body, throws.

The change may have gone through, so the step fails instead of acting again.

#### Migration

Return only failures that prove the mutation did not happen, and keep ambiguous errors (such as 5xx responses) as throws:

```diff
- if (!response.ok) throw new Error('order not found');
+ if (response.status === 404) return 'order not found';
+ if (!response.ok) throw new Error(`order request failed: ${response.status}`);
```
