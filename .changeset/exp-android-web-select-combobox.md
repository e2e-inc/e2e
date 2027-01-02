---
'@e2e-dev/mobile-experimental': patch
---

Fix `getByRole('combobox')` missing HTML `<select>` dropdowns in Android Chrome and WebViews.

`fill()` and `clear()` on an Android picker, including a native `Spinner`, now fail with `UNSUPPORTED_CAPABILITY` without touching the device. Tap the picker and then the option instead.
