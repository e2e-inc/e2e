---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` replaying on another table row or list item when a price moves between rows, or when reordered rows share their first cell.

A button without a unique test ID now replays only in a row with all of the recorded text. If some of it changes on every run, such as a date, give the button a unique test ID. Clear existing recordings of steps that act on rows with `npx e2e cache clear` to apply the check to them.
