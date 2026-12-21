---
'e2e': patch
'@e2e-dev/core': patch
---

Fix fractional boxes in screenshots. `screen.screenshot({ clip })` and `toHaveScreenshot({ clip })` round a fractional clip size down without `fullPage`, so a 100.5 by 70.5 clip is 100 by 70 pixels as in Playwright, not 101 by 70. With `fullPage`, `toHaveScreenshot({ clip })` now rounds the size to the nearest pixel, as Playwright does, so the same clip is 101 by 71, not 101 by 70. On the web and Electron, a `toHaveScreenshot({ scale: 'device', mask })` mask over an element at a fractional position now covers the element's first row and column of device pixels. A custom engine gets this mask rounding by setting `domClasses: true`, which now states that its located nodes are DOM elements.
