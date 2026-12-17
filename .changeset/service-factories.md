---
'e2e': patch
---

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

A service starts after the services in its `needs`, even ones with `autoStart: false`, and stops before them. Its `start` gets their values as tests do. Each key in `needs` is the name the service has in `services`, and its value is that same object.

See [Use a service in another service](https://e2e.com/docs/services#use-a-service-in-another-service).
