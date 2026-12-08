---
'@e2e-dev/bidi': patch
---

A request the browser blocked for a route just before `browser.unroute()` or `browser.unrouteAll()` removed the last route now goes to the network. It stayed pending for good, since removing the intercept does not release the requests it holds.
