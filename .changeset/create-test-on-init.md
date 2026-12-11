---
'e2e': patch
---

Add `createTest(config)` to infer target, platform, and service fixture types from `e2e.config.ts`, and generate `tests/e2e.ts` in `e2e init`.

`e2e init` now writes `e2e.config.ts` with `defineConfig`, creates `tests/e2e.ts`, and imports `test` from `./e2e.js` in generated tests. Existing test files importing `test` from `e2e` or an engine package keep working.

```ts
// tests/e2e.ts
import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
```

See [`createTest`](https://e2e.com/docs/reference/test#createtest).
