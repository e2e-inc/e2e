---
'@e2e-dev/web': patch
---

Fix Chromium `click()` and `press()` failing with `APP_NOT_OPEN` when they submit a form in a popup that then closes itself. The action now resolves once the popup closes, as it does when the popup closes without a navigation.
