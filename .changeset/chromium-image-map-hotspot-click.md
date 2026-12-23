---
"@e2e-dev/web": patch
---

Fix `click()`, `hover()`, and other pointer actions on Chromium failing with "another element (area) would receive the click" on an `<img usemap>` whose centre is on a hotspot. The action now goes through, and the hotspot gets the click, as in Playwright.
