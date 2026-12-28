---
'@e2e-dev/web': patch
---

Speed up `locator.count()` and `expect(locator).toHaveCount()` on pages with many matches: they count the matches without reading each one in full, about 4x faster for 5,000 matches.
