---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/mobile': patch
---

Add `device` to the input of an engine's `provision` and `start`: the device `e2e run --device` names. `mobile()` reads it over `E2E_DEVICE`, so the flag also picks the device of a target wrapped in `remote()` from `@e2e-dev/remote`, where the engine runs on another machine.

```ts
defineEngine({
  name: 'tv',
  version: '1.0.0',
  platform: 'tv',
  appIdentity: () => 'com.example.tv',
  provision: async ({ device }) => ({ resources: [await reserve(device)] }),
  start,
});
```

See [`provision`](https://e2e.com/docs/reference/engine#provision).
