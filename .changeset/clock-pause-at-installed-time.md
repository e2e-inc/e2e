---
'@e2e-dev/web': patch
---

Fix `context.clock.pauseAt(time)` on an open page failing with `INVALID_ARGUMENT` right after `context.clock.install({ time })` or `context.clock.setSystemTime(time)` set the same time. It now pauses at that time, as Playwright does, and fails only for a time before what the page has already read.
