---
'@e2e-dev/web': minor
---

**Breaking:** `web()` now drives Chromium directly over CDP instead of through Playwright, so `surfaceOf(context)` returns `undefined` for Chromium contexts, and unnarrowed locator queries that return more than 50,000 candidates fail fast instead of reading the whole page.

#### Migration

```diff
- web() // used surfaceOf(context) for Playwright Page / BrowserContext
+ web({ browser: 'firefox' }) // or 'webkit' when code needs surfaceOf(context)
```

See [surfaceOf](https://e2e.com/docs/reference/web#surfaceof).
