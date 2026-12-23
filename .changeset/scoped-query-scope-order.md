---
'@e2e-dev/core': patch
---

Fix `getByRole()` and the other `getBy*()` queries under a locator whose matches are not in document order listing their matches in document order, so `first()` could pick a different element than Playwright. `locator('small >> xpath=..').getByRole('button')` now lists the matches under the first scope match first, then the new ones under the next, as in Playwright.
