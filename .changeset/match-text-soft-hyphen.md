---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `toHaveText` and `toContainText` failing on text with a soft hyphen or zero-width space that `getByText` matches. A string passed to `toHaveText`, `toContainText`, or `toHaveAccessibleName` now ignores U+00AD and U+200B, as web locators already do.
