---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` replaying on another table row or list item when a price moves between rows, or when reordered rows share their first cell.

A button without a unique test ID now replays only in a row with all of the recorded text. If some of it changes on every run, such as a date, give the button a unique test ID and keep the row's first text stable.

Existing recordings of steps that act on rows need re-recording to apply the check. Find them with `npx e2e cache ls` and delete those files, or delete every recording, including hand-edited ones, with `npx e2e cache clear`.
