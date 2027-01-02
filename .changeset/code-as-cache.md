---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Record `agent.act()` steps as editable `.replay.md` files that hold test code, in place of JSON recordings.

The agent still acts through its tools. When the step passes, e2e writes each action as a line of code, adds the checks that proved the outcome as `expect` lines, and runs that code on later runs with no model call:

```js
await screen.getByRole('textbox', 'Search').fill(params.product);
await screen.getByRole('button', 'Add to cart').tap();
await expect(screen.getByRole('status')).toHaveText('1 item');
```

- On non-strict runs, when a control was renamed partway through an unedited recorded step and fails cleanly before acting, the agent does the rest of the step from there and repairs the recording in the same run.
- A replay or a step whose `mutates: true` tool threw stops acting once an action may have gone through without confirming, so it can't submit twice. Live screen actions that fail uncertainly skip recording and let the agent recover.
- A replay stops when an alert shows that the recording never saw, such as "Payment failed", even if the recorded checks pass.
- A failed check or an unexpected alert after the last recorded action now fails the step. The agent can look at the screen and explain it, but its verdict can't pass the step.
- A replay sends nothing when the step starts on another route than the recording did, or when the recorded outcome is already on the screen.
- [Project tools](https://e2e.com/docs/tools#cached-runs) run again on a replay, `mutates: true` ones included.
- A step isn't recorded when the agent types a value made during the run, such as a one-time code. Read it in the test and pass it with `unique()`.
- `agent.assert()` is no longer recorded, and calls the model on every run.
- Custom executors record a step when they act through `ctx.actions` and return `verify` on a passed verdict.
- `CacheStore` reads and writes source text with a version that changes on every write. `write` and `delete` must refuse a change when the version moved.
- In `report-v1.schema.json`, a step's `cache` no longer has `derived` or `notRecorded`. Its `reason` is never `truncated`, `wrong-context`, `gap`, `target-not-found`, `target-ambiguous`, or `viewport-changed`, and its `write` is never `no-change` but can be `superseded` or `not-recorded`.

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

Upgrade `@e2e-dev/acp` and `@e2e-dev/decision` together with `e2e`.

See [Caching](https://e2e.com/docs/cache).
