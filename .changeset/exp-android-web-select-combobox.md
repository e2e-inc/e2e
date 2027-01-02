---
'@e2e-dev/mobile-experimental': patch
---

Fix `getByRole('combobox')` missing HTML `<select>` dropdowns in Android Chrome and WebViews (where Chromium emits `android.view.View` with `roleDescription: "menu pop up button"`).
