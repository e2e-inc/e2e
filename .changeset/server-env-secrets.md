---
'e2e': patch
'@e2e-dev/core': patch
---

Pass `secrets.get(name)` directly in [`server()` env](https://e2e.com/docs/reference/config#server), including in an async env function.

```ts
server({
  executable: 'node',
  args: ({ port }) => ['app.js', String(port)],
  env: { API_KEY: secrets.get('apiKey') },
})
```

The runner resolves it when spawning the child. When a provider throws
during startup or a fill, the runner reports the provider by name without
its exception. Startup and unexpected exit messages also mask whole `env`
and `inheritEnv` values of four or more characters. Common plain settings
like `PORT=3000` stay readable unless you register them as secrets.
The server log stays raw.
