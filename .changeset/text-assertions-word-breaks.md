---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `toHaveText()`, `toContainText()`, and `toHaveAccessibleName()` failing on text with soft hyphens (`&shy;`) or zero-width spaces. `toHaveText('Donaudampfschifffahrt')` now passes for `Donau&shy;dampf&shy;schiff&shy;fahrt`, as in Playwright and as `getByText()` already matched it. A `RegExp` still sees those characters.
