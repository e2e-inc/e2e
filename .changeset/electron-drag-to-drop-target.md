---
'@e2e-dev/electron': patch
---

Fix `dragTo` on Electron so it drops on the target, as the web engine does, when the target must be scrolled into view, moves as the drag starts, or is re-rendered when the source is pressed. Before, it reported success without a drop or failed naming the source.
