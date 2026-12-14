---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Replace engine-defined fixtures with members on the automation context.

#### Migration

Declare the context once. The runner derives its `app`, `screen` and `context` fixtures from that type.

```ts
import type { ContextBase, EngineExtensionOf, EngineRuntime } from '@e2e-dev/core/engine';

interface PrinterContext extends ContextBase<'printer'> {
  print(): Promise<void>;
}

type PrinterRuntime = EngineRuntime<EngineExtensionOf<PrinterContext>>;
```

Return the runtime from `start()`. Implement `print` in the handle's `extend()` hook. The `screen` and `keyboard` hooks receive an `EngineScreenRef`. Resolve `{ first: true }` on each call because a restart can replace the first screen. Only `{ first: false, id }` carries a fixed ID.

Use `capacity()` for a concurrency limit. An engine reserving devices or browsers receives `demand` in `prepare` and returns `resources`. Each runtime receives one `resource` in `start`. The runner checks reservations for JSON safety before dispatch. Use the opaque `id` from `open` to name external recordings.
