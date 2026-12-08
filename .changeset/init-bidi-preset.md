---
'e2e': patch
---

`e2e init` offers the experimental WebDriver BiDi engine: `--engine bidi` adds `@e2e-dev/bidi` and a target named `bidi`. The CI pipeline `init` writes installs `@e2e-dev/bidi`'s pinned Chromium with `e2e-bidi install` for a project on that engine, and caches it, in place of or beside Playwright's.
