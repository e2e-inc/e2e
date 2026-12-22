---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByRole()` with `name` and raw `role=...[name=...]` selectors on Chromium keeping the text of a `visibility: collapse` descendant in the accessible name, so a menu item with a collapsed shortcut hint was named `Save Ctrl+S` instead of `Save`. Such text is now left out, as Playwright and Chromium's accessibility tree do.
