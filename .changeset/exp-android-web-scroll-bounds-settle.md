---
'@e2e-dev/mobile-experimental': patch
---

Wait up to 600 ms for Android Chrome/WebView accessibility bounds to flush after a scroll gesture before tapping a WebView element, preventing stale-bounds misclicks in nested web scrollers without slowing native lists.
