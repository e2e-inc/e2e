---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
---

Add the optional, experimental `files` member to `defineEngine`, listing the `extend()` members that take or return a file by its path. A target wrapped in `remote()` from `@e2e-dev/remote` moves those files between the runner and the host. The web, Electron and mobile engines declare theirs.

```ts
defineEngine({
  name: 'tv',
  version: '1.0.0',
  platform: 'tv',
  appIdentity: () => 'com.example.tv',
  start,
  files: { reads: [{ member: 'context.loadFixture', path: 'argument' }], writes: ['context.saveRecording'] },
});
```

See [`Engine`](https://e2e.com/docs/reference/engine#engine).
