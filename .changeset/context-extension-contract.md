---
'@e2e-dev/core': minor
'@e2e-dev/dom': patch
'e2e': minor
---

**Breaking:** Replace engine-defined fixtures with members on the automation context.

#### Migration

Declare the context once. Tests receive the same `context`, `context.app` and `context.screen` as the `context`, `app` and `screen` fixtures.

```ts
import type { ContextBase, EngineExtensionOf, EngineRuntime } from '@e2e-dev/core/engine';

interface PrinterContext extends ContextBase<'printer'> {
  print(): Promise<void>;
}

type PrinterRuntime = EngineRuntime<EngineExtensionOf<PrinterContext>>;
```

Return the runtime from `start()`. Implement `print` in the handle's `extend()` hook. The `screen` and `keyboard` hooks receive an `EngineScreenRef`. Resolve `{ first: true }` on each call because a restart can replace the first screen. Only `{ first: false, id }` carries a fixed ID.

Implement `navigate` and `back` on the session handle. Extensions cannot replace core screen methods. If your context declares metadata fields, supply the `metadata` object even when every field is optional.

Use `capacity()` for a concurrency limit. An engine reserving devices or browsers receives `demand` in `prepare` and returns `resources`. Each runtime receives one `resource` in `start`. The runner checks reservations for JSON safety before dispatch. Use the opaque `id` from `open` to name external recordings.

For a context that declares `newScreen()`, implement `screens.open` on every handle. Implement `screens.url` to provide `screen.url()` and browser matchers. Implement `screens.title` for a direct title read, or core uses the title from `screens.list`.

Replace `expectable` and `assertScreenLocator` with ordinary context or screen reads and `expect.poll()` in tests. The runner handles polling, negation and assertion messages. The internal DOM package drops `describeExpectedUrl`.
