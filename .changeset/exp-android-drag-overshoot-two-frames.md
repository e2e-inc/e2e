---
'@e2e-dev/mobile-experimental': patch
---

Fix Android `dragTo()` stopping one slot short in drag-to-reorder lists by holding the overshoot point for 40 ms (two 60 Hz frames) before returning to the drop point.
