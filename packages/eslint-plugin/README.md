# @e2e-dev/eslint-plugin

Oxlint and ESLint rules for [e2e](https://www.npmjs.com/package/e2e) tests.
The presets apply to `*.e2e.*` JavaScript and TypeScript files. They allow
empty object parameters for fixtures that have no dependencies.

## Install

```bash
npm install --save-dev @e2e-dev/eslint-plugin
```

Choose the setup for your linter.

## Oxlint

In `oxlint.config.ts`, extend the recommended preset.

```ts
import e2e from '@e2e-dev/eslint-plugin';

export default {
  extends: [e2e.configs.oxlint],
};
```

For `.oxlintrc.json`, use the path to the installed preset.

```json
{
  "extends": ["./node_modules/@e2e-dev/eslint-plugin/oxlint.json"]
}
```

For strict mode, use `e2e.configs.oxlintStrict` or `oxlint-strict.json`.

## ESLint 9+

Add the preset to your flat config in `eslint.config.mjs`. Keep your
TypeScript parser configuration if your tests use TypeScript.

```js
import e2e from '@e2e-dev/eslint-plugin';

export default [e2e.configs.recommended];
```

For strict mode, use `e2e.configs.strict`.

## Rules

Both recommended presets warn on `no-skipped-tests` and `expect-expect`.
All other rules are errors. Strict mode makes every rule an error.
Use the `e2e/` prefix when configuring individual rules.

| Rule | What it checks |
| --- | --- |
| `no-focused-tests` | Remove `.only` and `only: true`. |
| `no-skipped-tests` | Remove unconditional skips and fixmes, including `test.skipIf(true)` and `test.runIf(false)`. |
| `no-duplicate-titles` | Keep title paths unique across overlapping targets and platforms. |
| `valid-title` | Use a nonblank title without NUL, up to 512 UTF-8 bytes. |
| `valid-test-modifiers` | Use `{ serial: true }` on `describe` and `parallel` on `describe.configure`. |
| `valid-fixtures` | Destructure fixtures by name and await or return `use(value)`. |
| `expect-expect` | Assert in each runnable test, directly or through a local helper. |
| `no-standalone-expect` | Keep assertions out of test collection. |
| `no-conditional-expect` | Require assertions on every branch of a conditional. |
| `missing-await` | Await or return asynchronous e2e calls. |
| `prefer-web-first-assertions` | Use retrying `expect(locator)` matchers instead of one-shot reads or `expect.poll` wrappers. |
| `no-await-locator` | Remove `await` from lazy locator creation. |
| `no-screen-pause` | Remove interactive pauses before CI. |
| `no-test-sleep` | Wait for an observable change instead of a timer. |
| `no-agent-interpolation` | Keep agent instructions static. |
| `valid-agent-params` | Supply named params. In `agent.act`, the rule suggests keeping `unique()` values wrapped for replay. `--fix` leaves `.value` intact. |
| `no-secret-leak` | Keep secrets out of logs, strings and tags. |
