---
'@e2e-dev/desktop': patch
---

Add `desktop({ platform })`, which names the operating system of the machine the app runs on. It defaults to this machine's, so existing configs are unchanged. Set it when the engine is hosted on another machine through `remote()` from `@e2e-dev/remote`: a run on a machine with another system fails with `UNSUPPORTED_CAPABILITY`.

```ts
engine: remote({ endpoint, token, engine: desktop, options: { platform: 'windows', app: { appPath: 'build/Example.exe' } } }),
```
