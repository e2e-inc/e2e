---
'e2e': patch
'@e2e-dev/core': patch
---

Add an `expect` config group in `e2e.config.ts` for matcher defaults (`timeout` and `toPass`).

```ts
export default defineConfig({
  expect: { timeout: 10_000, toPass: { timeout: 10_000 } },
});
```

Top-level `assertionTimeout` and `toPass` still work; setting both spellings throws `INVALID_CONFIG`. See [expect](https://e2e.com/docs/reference/config#expect).
