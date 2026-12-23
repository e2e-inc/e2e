---
'@e2e-dev/web': patch
---

Fix `check()` and `uncheck()` on Chromium failing with "its checked state did not change" when the app replaces the control as the click starts, for example from a blur handler that re-renders the list. The action now clicks the control its locator matches again, as Playwright does.
