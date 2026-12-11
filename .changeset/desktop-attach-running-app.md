---
'@e2e-dev/desktop': patch
---

Add `desktop({ attach: true })` to attach an `e2e mcp` session to an already-running macOS app without quitting it on close.

```ts
open_session({ engine: { package: '@e2e-dev/desktop', options: { attach: true } }, app: { bundleId: 'com.apple.Finder' } })
```

If no copy is running, the session launches one and quits it on close as before. Currently macOS-only (refused on Windows). Requires `e2e` and `@e2e-dev/core` 0.27.0+.
