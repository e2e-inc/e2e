---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Fix `ignoreCase: true` on `toHaveText`, `toContainText`, `toHaveAccessibleName`, and `toHaveAttribute` ignoring the `web({ locale })` of the target. Strings now fold case in that locale, as in Playwright, so under `tr-TR` `İSTANBUL` matches `istanbul`.

Engine authors can set the new optional `locale` on a session handle for the same behavior.
