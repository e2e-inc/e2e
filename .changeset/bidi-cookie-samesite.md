---
'@e2e-dev/bidi': patch
---

Fix `browser.cookies()` reporting `sameSite: 'None'` for cookies with no `SameSite` attribute on `bidi()` targets.

Chromium now reports `'Lax'` (matching `@e2e-dev/web`) and Firefox omits the field so `browser.setCookies(await browser.cookies())` round-trips cleanly.
