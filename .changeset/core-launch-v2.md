---
'@e2e-dev/core': minor
---

**Breaking:** Change `launch()` to return the first `Context<Engine>` directly. Closing it closes every context `create()` made, then the engine.

Import `Context` from `@e2e-dev/core` for launched contexts with `storage`. The test fixture uses `Context` from `e2e` (also exported as `TestContext`) and takes a name and optional saved session in `create()`.

#### Migration

```diff
- import { launch } from '@e2e-dev/core';
- await using host = await launch(web(), { app: { url }, secrets: { PASSWORD } });
- await using session = await host.newSession();
- await session.app.open('/login');
- await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));
+ import { launch, secrets } from '@e2e-dev/core';
+ await using context = await launch(web(), { app: { url }, secrets: { PASSWORD } });
+ await context.app.open('/login');
+ await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
```

- **More contexts**: `context.create({ name, storage, signal })` opens another context on the same worker. Any number may be open at once.
- **Storage**: `context.storage.get()` reads cookies and local storage as one plaintext `Blob`; `storage.set(blob)`, `create({ storage })`, and `launch({ storage })` restore it, and `storage.clear()` clears it. The same `Blob` object carries, in-process, the secrets to redact, the engine version and app that read it (`SESSION_MISMATCH`), and its expiry (`SESSION_EXPIRED`).
- **Agent**: `launch({ agents, cache })` takes what `e2e.config.ts` takes, and `context.agent` runs it. `act(instruction, { cacheKey })` keeps one call's recording apart from another of the same instruction. A model failure the program catches stays with its call: it fails neither `close()` nor the other agents.
- **Secrets**: `launch({ secrets })` takes provider functions as `config.secrets` does, and a value given there wins over `E2E_SECRET_<NAME>`.

| Removed | Use |
| --- | --- |
| `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `Context` |
| `NewSessionOptions`, `host.newSession()` | `CreateContextOptions`, `context.create()` |
| `session.saveState()`, `SessionState`, `SessionStateKeyOptions` | `context.storage.get()`, then `launch({ storage })` or `create({ storage })` |
| `newSession({ state })` | `create({ storage })`, `launch({ storage })` |
| `SessionState.export({ key })`, `SessionState.import(data, { key })` | the plaintext `Blob`: encrypt it yourself before you write it anywhere. Bytes read back restore with no secrets to redact. |
| `session.context.name`, `session.context.target` | none: a `launch()` context has neither. `context.platform` names the platform. |
| `host.secret()` | `secrets.get(name)` |
| `CoreAgent`, `UncheckedAgent`, `CachingAgent`, `CachingActOptions` | `Agent`, `ActOptions` |
| `session.setDefaultTimeout()` | `launch({ timeout })` |
| `launch({ env })`, `launch({ handleSignals })` | `process.env`, and your own `SIGINT` handler that aborts `launch({ signal })` |
| deprecated aliases on a session, such as `session.browser` | the engine's members on `context` |

`createAgent(context, options)` takes a context. With `cache`, `act` no longer needs `cacheKey`, and `act(instruction, { cache: false })` fails with `INVALID_ARGUMENT`: pass `cache: 'off'` to run live. `cache` takes what `launch({ cache })` takes, resolved the same way (`read-only` in CI unless a mode is given, `E2E_CACHE_DIR`), and defaults to the context's. Calls without a `cacheKey` record apart for agents with another executor, model, tools, or `context`.
