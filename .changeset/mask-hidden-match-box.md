---
'e2e': patch
---

Fix `toHaveScreenshot({ mask })` on the web and Electron skipping a match that is hidden but keeps its box, such as one under `visibility: hidden`. The mask now covers its box, as Playwright does.
