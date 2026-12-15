---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/bidi': patch
---

Fix `app.open()` leaving the first tab open when it timed out before the call was aborted, and add `CallBudget.signal`, which aborts once the call is cancelled or its budget ran out.

```ts
const budget = new CallBudget(call, 'open');
budget.signal.addEventListener('abort', () => void dropTab(tab), { once: true });
```

See [`CallBudget`](https://e2e.com/docs/reference/engine#callbudget).
