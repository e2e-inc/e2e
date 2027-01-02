---
'@e2e-dev/mobile-experimental': patch
---

Fix integer overflow on Android when a view reports extreme coordinates such as `Int.MAX_VALUE` with a negative scrolled offset.
