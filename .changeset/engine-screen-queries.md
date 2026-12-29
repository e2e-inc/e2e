---
'@e2e-dev/core': patch
---

Add the optional, experimental `screenQueries(screen)` member to `defineEngine`, for engines whose `screen` hook adds locator builders such as `locator()`. A target wrapped in `remote()` from `@e2e-dev/remote` builds them on the runner.

```ts
defineEngine({
  name: 'tv',
  version: '1.0.0',
  platform: 'tv',
  appIdentity: () => 'com.example.tv',
  start,
  screenQueries: (screen) => ({ locator: (selector: string) => select(screen, selector) }),
});
```

See [`Engine`](https://e2e.com/docs/reference/engine#engine).
