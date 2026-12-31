---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `tap()` and other clicks on Firefox passing while a view transition waits for its update callback, although the click reached the page root and not the element. They now wait for the transition, as on Chromium and WebKit.
