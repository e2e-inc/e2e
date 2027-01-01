---
'@e2e-dev/eslint-plugin': patch
---

Add `@e2e-dev/eslint-plugin`, an Oxlint and ESLint 9+ plugin with 17 rules covering e2e test collection, fixtures, retrying assertions, replay-cache params, and secret hygiene.

```ts
import { defineConfig } from 'oxlint';
import e2e from '@e2e-dev/eslint-plugin';

export default defineConfig({
  extends: [e2e.configs.oxlint],
});
```

See [Linting](https://e2e.com/docs/linting).
