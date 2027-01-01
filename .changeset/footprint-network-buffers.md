---
'@e2e-dev/web': patch
---

Reduce Chromium memory usage during normal runs by enabling 200 MB durable response buffers only when `context.trackRequests()` or `context.waitForResponse()` is used.
