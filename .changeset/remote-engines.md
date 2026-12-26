---
'@e2e-dev/remote': patch
---

Add `@e2e-dev/remote`: run tests on one machine and drive the app on another. `serveEngine()` hosts any engine where the app can be driven, and `remote()` is the engine a runner elsewhere puts on a target.

```ts
// On the machine that can drive the app
await serveEngine({ engine: web, port: 4310, token: process.env.E2E_REMOTE_TOKEN! });

// e2e.config.ts on the runner
engine: remote({ endpoint: 'http://127.0.0.1:4310', token: process.env.E2E_REMOTE_TOKEN!, engine: web, options: { app: { url: 'http://localhost:3000' } } }),
```

`app.appPath` in `options` names an app on the host. Set `uploadApp: true` in `remote()` and `allowUploads: true` on the host to send a build from the runner instead.

See [Remote engines](https://e2e.com/docs/remote-engines).
