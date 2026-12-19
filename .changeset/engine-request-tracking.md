---
'@e2e-dev/core': patch
---

Add optional request tracking to `@e2e-dev/core/engine` so custom engines can report URLs the app requests or navigates to during a run.

Set `requests: true` on `Engine` to opt in. Runs such as `--result-cache` then launch handles with `trackRequests: true` and optional lower-case header names in `requestHeaders` on `EngineLaunchOptions`. Emit `request` events on `EngineEvent` with `url` and optional `prefetch`, `redirectedFrom`, and matching `headers`, or `{ type: 'request', untracked: true }` when the handle cannot observe every request. Among built-in engines, only fresh local Chromium contexts in `@e2e-dev/web` implement this API.

```ts
const engine = defineEngine({
  name: 'my-engine',
  version: '1.0.0',
  platform: 'web',
  requests: true,
  async start() {
    return {
      async launch(options) {
        if (options.trackRequests) {
          options.onEvent?.({ type: 'request', url: 'http://localhost:3000/pricing' });
        }
        return { async dispose() {} };
      },
      async dispose() {},
    };
  },
});
```

See [Events](https://e2e.com/docs/reference/engine#events).
