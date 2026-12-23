---
'@e2e-dev/web': patch
---

Fix `toBeInViewport()` on Chromium sometimes passing on a page with slow frames for an element that `clip-path` hides or that sits in a closed `<details>`. It now fails with viewport ratio 0, as in Playwright.
