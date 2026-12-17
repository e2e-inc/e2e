---
'e2e': minor
---

**Breaking:** Fail with `INVALID_CONFIG` when `services` registers the same service object under two names, because e2e now matches services by object identity.

Add `needs` to `defineService` so a service can start and use other services.

```ts
const seed = defineService({
  needs: { backend },
  autoStart: false,

  async *start({ services }) {
    yield { user: await services.backend.createUser('ada') };
  },
});

export default defineConfig({
  services: { backend, seed },
  targets: [{ name: 'shop', engine: web(), needs: { seed } }],
});
```

A service starts after the services in its `needs`, even if they set `autoStart: false`, and stops before them. `start` receives their values in the same form tests get. Each key in `needs` must match the service's name in `services`, and its value must be that same object.

See [Use a service in another service](https://e2e.com/docs/services#use-a-service-in-another-service).

#### Migration

Call `defineService` again for the second name:

```diff
- services: { beta: mock, alpha: mock },
+ services: { beta: mock, alpha: defineService({ ...mock }) },
```
