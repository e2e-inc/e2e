---
'@e2e-dev/web': patch
---

Fix `locator.fill()` on Chromium failing with `ACTION_FAILED` ("did not keep keyboard focus") on a field whose focus handler blurs it, such as a phone field with an on-screen keypad. The text now reaches the field when focus falls back to the page body, as in Playwright; the fill still fails when the app moves focus to another element or frame.
