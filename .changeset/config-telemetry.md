---
'e2e': patch
---

Add `telemetry: false` to `e2e.config.ts` to disable anonymous usage telemetry project-wide without setting `E2E_TELEMETRY_DISABLED`.

```ts
export default defineConfig({
  telemetry: false,
  targets: [/* ... */],
});
```

Applies to every command that loads the config (`run`, `explore`, `mcp`, `telemetry`), suppresses the first-run notice when disabled, and makes `e2e telemetry --config <path>` exit 2 if the config cannot load. See [telemetry](https://e2e.com/docs/reference/config#telemetry).
