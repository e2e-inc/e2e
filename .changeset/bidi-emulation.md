---
'@e2e-dev/bidi': patch
---

A `bidi()` target takes `locale`, `timezoneId`, `userAgent`, `colorScheme`, `reducedMotion`, `deviceScaleFactor`, and `viewport: null`, and its `browser` fixture has `emulateMedia`, as on `@e2e-dev/web`. They apply to every tab and frame of the attempt, popups included, and survive `app.clearState()`. On Firefox, `reducedMotion` is a launch preference for the whole run, and `emulateMedia` can't change it.
