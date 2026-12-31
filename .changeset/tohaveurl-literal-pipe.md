---
'e2e': patch
---

Fix `expect(screen).toHaveURL()`, and `screen.waitForURL()` on Electron, failing on Chromium for a URL string with a `|` in its path. Chromium reports that `|` as `%7C`, and a `|` written as itself now matches both spellings.
