---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `locator.boundingBox()` inside a `frameLocator` returning only the part the iframe shows, or `null` for an element scrolled out of the iframe. It now returns the element's whole box, as Playwright does and as it already did for an element an `overflow: hidden` container clips.
