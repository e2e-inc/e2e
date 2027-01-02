---
'@e2e-dev/mobile-experimental': patch
---

Hold the Android drag overshoot point for 40 ms (two 60 Hz frames) before returning to the drop point so per-frame touch batching does not drop the overshoot during drag-to-reorder gestures, and raise `DRAG_REST_MS` to 150 ms to match.
