---
'@e2e-dev/bidi': patch
---

Add observation `pixelFallback` and per-frame read caps (3s per frame, 15s per document), retry screenshots spoiled by navigation, align scrolled locator screenshots on both browsers, save and restore IndexedDB and all loaded origins' `localStorage` in sessions, record trace screens and the page user agent, activate a closed tab's opener or most-recently-active tab, match `web()`'s `userActivation: false` on `evaluate`, and fail observation and node reads after an unanswered dialog.
