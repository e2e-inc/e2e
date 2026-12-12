---
'@e2e-dev/bidi': patch
---

Fix Firefox pointer clicks inside cross-origin iframes near the bottom of the viewport by growing the Firefox client window via `browser.setClientWindowState` when the requested viewport plus browser chrome exceeds the headless window bounds.
