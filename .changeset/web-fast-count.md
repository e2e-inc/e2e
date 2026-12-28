---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Speed up `locator.count()` and `expect(locator).toHaveCount()` on pages with many matches. For CSS selectors, test ids, placeholders, and text locators without `visible`, the count no longer reads each match in full, about 4x faster for 5,000 matches. Role, label, and `visible` locators get a smaller gain.
