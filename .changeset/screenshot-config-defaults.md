---
'e2e': patch
'@e2e-dev/core': patch
---

Add `expect.toHaveScreenshot` in `e2e.config.ts` to configure default screenshot comparison tolerances once.

```ts
export default defineConfig({
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } },
});
```

Accepts `threshold`, `maxDiffPixels`, and `maxDiffPixelRatio`; per-call options override the defaults. See [expect](https://e2e.com/docs/reference/config#expect).
