---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` retrying a tap on the wrong row after a list reorders.
In rows numbered like "1", "Row 1 of 2" or "Item 1/2", the tap is retried only
if a test ID, a unique name or the row's own name shows it is the same button.
Otherwise it fails with `LOCATOR_NOT_FOUND`, even when the rows did not move.
A replacement that looks exactly like the old row can still be tapped.
