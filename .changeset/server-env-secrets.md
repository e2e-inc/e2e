---
'e2e': patch
'@e2e-dev/core': patch
---

Pass `secrets.get(name)` directly in [`server()` env](https://e2e.com/docs/reference/config#server), including inside an async `env` function.

```ts
server({
  executable: 'node',
  args: ({ port }) => ['app.js', String(port)],
  env: { API_KEY: secrets.get('apiKey') },
})
```

The runner resolves the secret at spawn and masks its value in error
excerpts, while the log file stays raw.
