---
"@e2e-dev/web": patch
---

`web({ forcedColors })` and `browser.emulateMedia({ forcedColors })` emulate the `forced-colors` media feature, as Playwright's option does: `'active'` renders pages as Windows high-contrast mode does, so a test can catch content that disappears when the OS replaces the page's colors, and `'none'` turns it off. [Media emulation](https://e2e.com/docs/reference/web#media-emulation)
