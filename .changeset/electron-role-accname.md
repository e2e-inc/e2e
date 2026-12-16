---
'@e2e-dev/electron': minor
---

**Breaking:** `getByRole` in Electron now follows W3C accessible names for `listitem`, `status`, and `alert` (instead of matching their text content) and no longer treats bare `contenteditable` elements without an explicit role as `textbox`, matching `web()` and Playwright.
