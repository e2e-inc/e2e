---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Fail fast with `INVALID_CONFIG` when a process loads two different versions of `@e2e-dev/core`.

Prevents silent state corruption when a global `e2e` binary or engine loads a mismatched `@e2e-dev/core`. The error names both versions and install paths. Two copies of the same version still share a process.

#### Migration

Align `e2e` and `@e2e-dev/core` to a single version in your project and run the project's local `e2e` binary (`npx e2e` / `pnpm exec e2e`).
