---
'@e2e-dev/web': patch
---

Fix `pressSequentially()` and `press()` on a disabled field sending the keys to the field that had focus before. `focus()`, `press()`, and `pressSequentially()` now wait for a disabled or inert element to take focus and fail with `ACTION_FAILED` at the timeout. On WebKit and Firefox, `focus()` and `press()` on an element whose focus handler moves focus to another element now fail at once, as on Chromium.
