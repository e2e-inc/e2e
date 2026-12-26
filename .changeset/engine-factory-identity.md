---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
---

Add `identity` to the `web`, `mobile`, `desktop` and `electron` factories: the name and version of every engine the factory returns, readable without calling it.

```ts
import { mobile } from '@e2e-dev/mobile';

mobile.identity; // { name: 'mobile', version: '0.14.0' }
```

A host started with `serveEngine()` from `@e2e-dev/remote` reports it on `GET /health`, so an orchestrator can check a host's engine version before it sends a run. See [Remote engines](https://e2e.com/docs/remote-engines).
