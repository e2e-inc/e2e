---
'@e2e-dev/web': patch
---

Fix Chromium `dragTo()` pressing a different element, or failing with "it is still moving", when hovering the source changes its size or starts an animation. The drag now starts where the pointer hovered the source, like Playwright.
