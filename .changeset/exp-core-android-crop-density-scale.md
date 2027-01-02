---
'@e2e-dev/core': patch
'@e2e-dev/mobile-experimental': patch
---

Add optional `EngineSnapshot.screenshotScale` so `locator.screenshot()` and `screen.screenshot({ clip })` crop Android screenshots at the exact device pixel scale instead of deriving a skewed scale from integer-rounded `dp` viewports.
