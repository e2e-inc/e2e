---
"@e2e-dev/electron": patch
---

Fix mouse `screen.swipe()` and `scrollUntilVisible()` on Electron scrolling by a share of the window instead of a share of the scroll container under the pointer, which jumped past targets in a small list.
