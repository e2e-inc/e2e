---
'@e2e-dev/web': patch
---

Fix a full-page `screenshot()` in Chromium failing with `POLICY_DENIED` on a scroll-snapped page that is not at its first snap point. A scroll during the capture now withholds the screenshot only when the page has a field to mask.
