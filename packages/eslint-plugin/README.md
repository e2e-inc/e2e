# @e2e-dev/eslint-plugin

Oxlint and ESLint rules for [e2e](https://www.npmjs.com/package/e2e) tests.

## Install

```bash
npm install --save-dev @e2e-dev/eslint-plugin
```

## Oxlint

```ts
import { defineConfig } from 'oxlint';
import e2e from '@e2e-dev/eslint-plugin';

export default defineConfig({
  extends: [e2e.configs.oxlint],
});
```

Or in `.oxlintrc.json`:

```json
{
  "extends": ["./node_modules/@e2e-dev/eslint-plugin/oxlint.json"]
}
```

## ESLint

```js
import e2e from '@e2e-dev/eslint-plugin';

export default [e2e.configs.recommended];
```

See the [Linting docs](https://e2e.com/docs/linting) for the rule list and type-aware Oxlint setup.
