---
'@e2e-dev/core': patch
---

Add `position` to the `scrollIntoView` engine action. `tap({ position })` sets it to the tap's offset so an engine can bring that point into view, not only the node; an engine that ignores it keeps scrolling the whole node.
