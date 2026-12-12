---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** `launch()` inside a running `e2e` test now fails with `INVALID_CONFIG`. A test's report no longer records the steps, screenshots, or video of a `launch()` context, and the test no longer closes one. Use `context.create()` to open another context inside a test. A worker fixture can still call `launch()`.

`context.create()` names may now start with `launch-`.

#### Migration

```diff
- import { launch } from '@e2e-dev/core';
- import { web } from '@e2e-dev/web/engine';
- await using second = await launch(web(), { app: { url: app.baseUrl } });
+ await using second = await context.create({ name: 'second' });
```
