---
'e2e': patch
---

Add `autoStart` to `defineService` and `needs` to targets so a service starts only for the targets that use it.

```ts
const payments = defineService({
  autoStart: false,
  async *start() {
    yield { url: 'http://127.0.0.1:4010' };
  },
});

export default defineConfig({
  services: { payments },
  targets: [
    { name: 'shop', engine: web(), needs: { payments }, app: { url: 'http://localhost:3000' } },
    { name: 'blog', engine: web(), app: { url: 'http://localhost:3001' } },
  ],
});
```

A service with `autoStart: false` starts only when a target running tests lists it in `needs`, or when a service that starts needs it. In `e2e mcp`, the same rule applies to the targets of open sessions.

For an `autoStart: false` service, only targets that list it in `needs` see its value. Other targets get `undefined`, and setting `targets` on a test narrows `services` to match.

See [Start a service for some targets](https://e2e.com/docs/services#start-a-service-for-some-targets).
