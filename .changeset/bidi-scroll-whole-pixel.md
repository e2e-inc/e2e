---
'@e2e-dev/bidi': patch
---

On Firefox, the bidi engine moves the page to a whole pixel after it scrolls an element into view. Firefox can stop at a fractional offset at the end of a page, where it measures boxes from the fraction but paints at a whole pixel, so `expect(locator).toHaveScreenshot()` cut its image one row off.
