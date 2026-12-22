---
'e2e': minor
'@e2e-dev/core': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Move the app under test from the target's `app` into the engine factory, and start the app as a `server()` service instead of a target `command`.

#### Migration

```diff
- import type { E2EConfig } from 'e2e';
+ import { defineConfig, server } from 'e2e';

- export default {
+ export default defineConfig({
+   services: {
+     app: server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)] }),
+   },
    targets: [{
-     engine: web({ viewport }),
-     app: {
-       url: 'http://127.0.0.1:0',
-       command: { executable: 'pnpm', args: ['dev', '--port', '{port}'] },
-       identity: 'shop',
-     },
+     engine: web({ viewport, app: { service: 'app' } }),
+     appIdentity: 'shop',
    }],
- } satisfies E2EConfig;
+ });
```

- **Engine factories**: `web({ app: { url | service, basicAuth, headers, credentialOrigins, permissions } })`, `mobile({ platform, app: { bundleId, appPath, launchArguments, permissions, linkBase } })`, `desktop({ app: { bundleId, appPath, launchArguments } })`, and `electron({ app: { appPath, launchArguments } })`. `web()` needs `app.url` or `app.service`, `mobile()` and `desktop()` need `bundleId` or `appPath`, and `electron()` needs `app.appPath` or `executablePath`. A target with `app` (or `web()` with top-level `headers` or `credentialOrigins`) fails with `INVALID_CONFIG`.
- **`appIdentity`**: `app.identity` moves onto the target as `appIdentity` (or `launch(engine, { appIdentity })`).
- **`server()` and `ServiceStartContext`**: `server()` spawns a process, polls `readyPath` until it answers 200-499, and yields `{ url, port }`. Without `port`, each run picks a free one and passes `{ port, services }` to a sync or async `args` or `env` function. `reuseExisting` requires a fixed `port`. In `e2e mcp` and `e2e session`, open sessions share one running server until the last user closes. Service `start()` callbacks now also receive `projectRoot`, `env`, `notice`, and `fail`.
- **Target `command` and `readyUrl`**: removed. Both fail with `INVALID_CONFIG` pointing at `server()`.
- **`app: { service }`**: starts the named service (even with `autoStart: false`) for selected targets that use it, and validates the name and `{ url: string }` shape in `defineConfig`.
- **`environment`**: always defaults to `'test'`, dropping the old `'production'` default for non-loopback and non-`*.test` targets. Those targets now key replay cache and saved sessions on `'test'`, so they miss their cache once and won't restore saved sessions unless you set `environment: 'production'` (or `'staging'`).
- **`app.basicAuth.password`**: takes `string | undefined` (plain string of at least 6 characters, not `secrets.get()`). An unset or empty password loads cleanly so unselected targets don't break a run, and fails with `INVALID_CONFIG` when that target starts. `web()` redacts it without a `secrets` entry. Engines can also declare `redactions()`.
- **Replay cache and sessions**: e2e reuses recordings and saved sessions only for the same app. That name comes from the target's `appIdentity`, or from the engine when unset (a URL's origin and path, `service:<name>`, a bundle ID, or a path from the project root). A packaged Electron `executablePath` differs per OS, so each OS keeps its own recordings unless you set `appIdentity`. Even then, a step recorded in a window with a `file:` URL replays only where the app is at the same path. Coming from 0.26, existing recordings miss once, so `--strict-cache` fails. Run once without `--strict-cache`, commit the cache, then turn `--strict-cache` back on.
- **Reports**: target records carry `appIdentity` instead of `baseOrigin`, and `e2e merge-reports` rejects shards that ran one target with different `appIdentity` values. Shards that share an `appIdentity` or `service:<name>` merge even when they ran against different URLs, so give each deployment its own `appIdentity` when their results must not mix.
- **`--since-last-run`**: with the same config, leaves out a test that passed under the same `appIdentity`, even if the URL changed.
- **`agent.assert` evidence**: keeps a screenshot only when the executor observed the screen before its verdict.
- **`@e2e-dev/core`**: `launch()` and `prepare()` take `appIdentity` and `environment` instead of `app`: `launch(web({ app: { url } }))`. For a served app, pass its value in `services`, like `launch(web({ app: { service: 'frontend' } }), { services: { frontend: { url } } })`.
- **`e2e mcp`**: `open_session` drops `app`. Pass it in the engine options instead: `{engine: {package: "@e2e-dev/web", options: {app: {url}}}}`. Sessions on one config file share each service they need.

See [`server()`](https://e2e.com/docs/reference/config#server) and [The app under test](https://e2e.com/docs/reference/config#the-app-under-test).
