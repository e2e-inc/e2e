---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `locator.boundingBox()` leaving out SVG strokes and markers. On Chromium and Electron, the box of a `<g>`, `<use>`, or `<text>` now includes its stroke, and the box of a shape includes its markers, such as the arrowhead of a `<line>`. On Firefox and WebKit, the box of an SVG element is the box the browser reports, which on Firefox includes them as Playwright's box does.
