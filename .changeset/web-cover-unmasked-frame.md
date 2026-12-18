---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` and `locator.screenshot()` on Chromium failing with `POLICY_DENIED` when one frame of the page could not be masked: that frame is now painted over whole and the rest of the page is captured.
