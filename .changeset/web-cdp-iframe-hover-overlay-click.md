---
'@e2e-dev/web': patch
---

Fix `click()`, `dblclick()`, and `secondaryTap()` on Chromium inside an iframe failing with `ACTION_FAILED` ("another element would receive the click") when hovering the target shows a tooltip or overlay right after the pointer enters. The press now reaches the target, as it already did in the main frame and as in Playwright.
