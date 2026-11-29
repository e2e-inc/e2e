---
'@e2e-dev/core': patch
---

An error that every engine's stale read or timeout becomes (`node became stale`, `operation timed out`), on a locator, an action, or a fixture call, now ends with the engine's reason, as in `node became stale: getByRole("button") (the window was read only in part ...)`. This holds for the web, mobile, desktop, and Electron engines alike. The words before the reason are unchanged, so text that matched them still does.
