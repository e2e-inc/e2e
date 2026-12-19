---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` on Chromium failing with `POLICY_DENIED` when the page shows an SVG document in an `<iframe>` or `<object>`.
