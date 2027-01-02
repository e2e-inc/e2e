---
'@e2e-dev/mobile-experimental': patch
---

Fix taps landing on the wrong element right after scrolling a web page in Android Chrome or a WebView.

`scrollIntoView()` in a web page now waits for at least 600 ms of stillness after each drag, unless `settle` is `false` or `0`.
