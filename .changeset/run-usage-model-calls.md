---
e2e: patch
---

Add model call counts and price coverage to run totals. `run.usage` in `report.json` and the new `usage` field of the `run-finished` event carry `modelCalls`, `pricedModelCalls`, `modelCostStatus`, `noModel`, and `strictCache`. The terminal and Markdown summaries show `cost unavailable` when the provider reports no price, and `(partial, N unpriced)` when it prices only some calls.

A custom test filter can count its own model calls with the optional `TestFilterContext.startModelCall()`:

```ts
const finish = context.startModelCall?.();
const answer = await askModel(prompt);
finish?.({ inputTokens: answer.inputTokens, outputTokens: answer.outputTokens });
```

See [custom filters](https://e2e.com/docs/filters).
