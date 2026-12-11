---
'@e2e-dev/desktop': patch
---

Fix macOS `press` (without `physicalInput`) silently succeeding when a shortcut's menu item is disabled in a background app.

`press` now fails with `ACTION_FAILED`, naming the disabled menu item (such as Bold, Close, or Save) and advising to bring the app to the front.
