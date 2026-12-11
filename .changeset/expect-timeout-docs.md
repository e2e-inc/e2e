---
'e2e': patch
'@e2e-dev/core': patch
---

Deprecate top-level `assertionTimeout` and `toPass` config keys in TypeScript types in favor of `expect.timeout` and `expect.toPass`.

`e2e run --help` now references `expect.timeout` as the default for `--assertion-timeout`. Both old keys continue to work.
