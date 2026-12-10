---
"@e2e-dev/electron": patch
---

Add `electron({ touchscreen: true })` to emulate a touchscreen in every window of an Electron app. `tap()`, `doubleTap()`, `check()`, `uncheck()`, `longPress()`, `dragTo()`, `swipe()`, `screen.tapAt()`, `screen.doubleTapAt()`, `screen.swipe()`, and file-chooser taps send touch events, while `click()`, `dblclick()`, `hover()`, `secondaryTap()`, and `context.mouse` stay mouse input, so one test can exercise both pointing devices.
