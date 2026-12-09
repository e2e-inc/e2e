---
'@e2e-dev/core': patch
---

`@e2e-dev/core/engine` exports the browser provider seam: `BrowserProvider` and its types, `LeasedBrowsers`, and `releaseEach`, so every browser engine that attaches over CDP takes the same providers. `@e2e-dev/web/engine` still exports the provider types and `releaseEach`.
