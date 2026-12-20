---
'@e2e-dev/web': patch
---

Fix `locator.clear()` and `locator.fill('')` on Chromium passing without clearing an input or textarea whose `keydown` handler cancels the `Delete` key. A field is now cleared with no key event, as `fill()` enters text. A field that refuses that edit, such as a digits-only mask, still gets a `Delete` key.
