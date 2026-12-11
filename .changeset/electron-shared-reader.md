---
'@e2e-dev/electron': patch
'@e2e-dev/core': patch
'@e2e-dev/bidi': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Switch `@e2e-dev/electron` to the shared `@e2e-dev/dom` in-page reader used by `web()` and `bidi()`, aligning roles, names, and locator behavior across browser engines.

Observations and locators on Electron may change, so re-record any cached agent step that fails with `REPLAY_STALE` under `cache.strict`. Key changes:

- **Electron**: matches web role/name rules, document order, and `display: none` visibility; caps observations at 3,000 nodes (down from 5,000) and fails locators over 50,000 elements; `electron.locator()` reaches script-attached closed shadow roots; `ElementInternals` roles and declarative closed shadow roots are not read.
- **All web engines**: align heading/listitem/row/treeitem `level` with Playwright (`<h2 aria-level="3">` is level 2), exclude controls slotted under hidden/`aria-hidden` shadow elements, and fix form controls named `children` hiding siblings.
- **BiDi**: role queries exclude `aria-hidden` nodes and match label-drawn zero-size checkboxes/radios; CSS/test-id selectors match non-observed elements like `<title>` and `<meta>`.
- **Engine contract**: `resolveExpression` accepts `offTree`; `@e2e-dev/electron` and `@e2e-dev/bidi` now require `@e2e-dev/core` 0.27.0+.
