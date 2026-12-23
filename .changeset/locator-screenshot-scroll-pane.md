---
'e2e': patch
---

Fix `expect(locator).toHaveScreenshot()` keeping only the part inside the viewport of a match taller than the viewport in a scroll pane, on a page no taller than the viewport, so a longer match still passed. The whole match box is now compared, as Playwright does, and the part past the end of the page is transparent.
