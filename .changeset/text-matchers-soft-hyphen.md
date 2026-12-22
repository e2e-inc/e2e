---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `toHaveText()` and `toContainText()` failing on text that contains soft hyphens (`&shy;`) or zero-width spaces, such as `Donau&shy;dampf&shy;schiff` for `'Donaudampfschiff'`. Text assertions now drop those characters before they compare, as `getByText()` and Playwright do.
