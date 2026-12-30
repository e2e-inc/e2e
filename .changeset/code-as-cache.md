---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Record agent steps as editable `.replay.md` files that hold the code the agent ran, in place of JSON recordings.

The built-in agent now acts by writing JavaScript with the fixtures of a test (`screen`, `app`, `context`, `services`, `expect`), the step's `params` and `secrets`, and your project tools. e2e saves that code, ending with the `expect` that proved the outcome, and runs it on later runs with no model call. Steps that read an order number from the page or a one-time code from a tool now replay, and so does `agent.extract`. `agent.assert` still calls the model on every run.

- The code runs in the e2e process with your permissions. Use CI or a container for apps that show content you don't trust. See [Agent code](https://e2e.com/docs/reference/security#agent-code).
- When a control was renamed partway through a recorded step, the agent does the rest of the step from there and the recording repairs itself in the same run.
- A step stops acting once an action may have gone through, or a piece of its code fails after acting, so it can't submit twice. That includes swipes and project tools that throw, and a replay whose last check fails.
- Project tools with `mutates: true` run again on a replay.
- The built-in agent no longer has an `observe` tool: each `run_code` result shows what changed. Executors built on `createGrammarTools` keep theirs.
- `CacheStore` reads and writes source text with a version that changes on every write. `write` and `delete` must refuse a change when the version moved.
- In `report-v1.schema.json`, a step's `cache` no longer has `derived` or `notRecorded`. Its `reason` is never `truncated`, `wrong-context`, `gap`, `target-not-found`, `target-ambiguous`, or `viewport-changed`, and its `write` is never `no-change` but can be `superseded` or `not-recorded`.
- Custom executors are recorded only when they act through `ctx.code`.

#### Migration

Old recordings no longer replay. If you commit recordings, change the ignore rule:

```diff
- .e2e/cache/
+ .e2e/cache/*
+ !.e2e/cache/*.replay.md
```

Then clear the cache, record once with a model, and commit the new files:

```bash
npx e2e cache clear
npx e2e run
```

See [Caching](https://e2e.com/docs/cache).
