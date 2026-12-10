---
"@e2e-dev/bidi": patch
---

Add `bidi({ touchscreen: true })` to emulate a touchscreen on Chromium. The page reports a touchscreen, and `tap()`, `doubleTap()`, `tap({ count })`, `longPress()`, `check()`, `uncheck()`, `dragTo()`, `swipe()`, `screen.tapAt()`, `screen.doubleTapAt()`, and file-chooser taps send touch input. `click()`, `dblclick()`, `hover()`, `secondaryTap()`, and `context.mouse` stay mouse input. On Firefox, which cannot emulate a touchscreen over WebDriver BiDi, every attempt fails with `UNSUPPORTED_CAPABILITY`.
