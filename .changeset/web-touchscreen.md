---
"@e2e-dev/core": patch
"e2e": patch
"@e2e-dev/web": patch
"@e2e-dev/mobile": patch
"@e2e-dev/desktop": patch
"@e2e-dev/electron": patch
"@e2e-dev/bidi": patch
---

Add `web({ touchscreen: true })` to emulate a touchscreen on a web target. Tap operations (`tap()`, `doubleTap()`, `check()`, `uncheck()`, `screen.tapAt()`, `screen.doubleTapAt()`, and file-chooser taps) dispatch touch events on Chromium, Firefox, and WebKit; on Chromium, `longPress()`, `dragTo()`, and `swipe()` also dispatch native touch events, while on Firefox and WebKit those gestures throw `UNSUPPORTED_CAPABILITY`. `click()`, `dblclick()`, `hover()`, and `secondaryTap()` stay mouse input so one test can exercise both pointing devices.

For engine authors, `LocatorAction` now carries `pointer?: 'mouse'` on `tap`, `doubleTap`, and `multiTap` (for `click()` and `dblclick()`), and `PointerAction` carries it on `tap` (for `click({ position })`).
