---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Fix `expect(locator).toHaveScreenshot()` on the web failing with `ACTION_FAILED` when an endless CSS animation keeps the element moving, such as a loading spinner.

The element is scrolled into view without waiting for it to hold still, and compared as drawn with animations stopped. Engine authors can declare `measuresSubject` to receive the locator in `observe` options as `subject`.
