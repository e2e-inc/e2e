---
'@e2e-dev/desktop': patch
---

Fix `desktop({ attach: true })` opening an empty screen on macOS apps running with no window open (such as Finder).

When attaching to the sole running copy, the engine sends the standard macOS reopen event in the background without stealing focus.
