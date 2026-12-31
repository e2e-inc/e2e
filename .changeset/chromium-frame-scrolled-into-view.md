---
'@e2e-dev/web': patch
---

Fix blank iframes in Chromium screenshots: a cross-origin frame that had just scrolled back into view, for example through `locator.screenshot()`, was captured before it painted.
