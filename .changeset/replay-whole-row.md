---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` replaying on another table row or list item when rows share their first cell or a value such as a price moves between them.

A control without a unique test ID now replays only in a row whose text matches the recording. If that text changes on every run, such as a date, give the control a unique test ID.
