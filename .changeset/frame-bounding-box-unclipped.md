---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `boundingBox()` returning `null` or a cut-off box for an element in an iframe that the iframe scrolls partly or fully out of view. It now returns the element's whole box, as it does for an element below the fold of the page and as Playwright does. The agent's view and positioned actions still use the part the iframe shows.
