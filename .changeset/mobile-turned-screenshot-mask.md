---
'@e2e-dev/mobile': patch
---

Withhold a screenshot with a secure field on screen when the image comes back turned 90 degrees from the screen, as an iOS simulator's capture can in landscape. The masks were scaled and painted in landscape coordinates onto the portrait image, which left the field visible. The same goes for an iOS simulator app window, such as Split View, whose place on the screen can't be proven. `screen.screenshot()` and `locator.screenshot()` now fail with `POLICY_DENIED`, as does `toHaveScreenshot()`, and an agent step's observation goes without pixels.
