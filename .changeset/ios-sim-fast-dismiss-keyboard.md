---
'@e2e-dev/mobile-experimental': patch
---

Speed up `keyboard.dismiss()` on iOS simulators when no keyboard is shown after `app.open()` on an app already in front or after simulator settings changes (`setAppearance`, `setLocation`, `setPermission`, `setLocale`, `setOrientation`).
