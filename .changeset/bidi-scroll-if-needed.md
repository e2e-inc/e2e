---
'@e2e-dev/bidi': patch
---

The bidi engine scrolls an element into view the way Chromium's own "if needed" scroll does, which the web engine uses: an element that already shows in part moves only to its nearest edge, and one wholly off screen is centred. A box larger than the window, such as `body`, no longer jumps to its middle, so `expect(locator).toHaveScreenshot()` of it matches a screenshot taken on the web engine.
