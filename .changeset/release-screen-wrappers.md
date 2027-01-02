---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/web': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing closed screen objects returned by `context.screens()`, `context.newScreen()`, and `context.waitForScreen()`. Update `@e2e-dev/web` and `@e2e-dev/core` together: with an older web build, a tab can lose its extension state when the CDP connection drops.
