---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `locator('body').pressSequentially()` failing with "nothing that takes keystrokes has focus" on the web engine, and "nothing that takes text has keyboard focus" on Electron. The keys now reach the page, as in Playwright, so `document` keyboard shortcuts react. Engines get `targeted: true` on these `keyboard.type` calls.
