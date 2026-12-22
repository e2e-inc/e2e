---
'@e2e-dev/web': patch
---

Fix `dragTo()` on Chromium failing when pressing the source is what readies the drop target, as with a zone that pointerdown enables or stops animating, or a popover source that a scroll would close. It now presses the source first and then waits for and scrolls to the target, as Playwright does; a drag that fails still does not click the source.
