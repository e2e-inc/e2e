---
'@e2e-dev/mobile': patch
---

Fix `screen.keyboard.type()` and `locator.pressSequentially()` on Android filling only the first of several one-character boxes that move focus. Text of up to 40 characters now reaches the app one key at a time, as on iOS.
