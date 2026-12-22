---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `screen.screenshot({ clip })`, `locator.screenshot()`, and `toHaveScreenshot()` clips and masks on fractional boxes being 1 px off from Playwright. Clips keep their floored CSS size, locator crops enclose the element, masks cover every device pixel the element paints, and crops at a fractional `deviceScaleFactor` such as 1.25 no longer gain a pixel.
