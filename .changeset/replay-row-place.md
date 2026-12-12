---
"e2e": patch
"@e2e-dev/core": patch
---

Fix a replay pressing the same-named control in another row when the control leads its row or every row shares the same glyph key.

A recorded place now applies only when the recording proved its controls sat together in one container, or with no container above them. Across rows or cards, or for a place stored before recordings carried that proof, the step hands off at once: a point tap no longer falls back to the recorded pixel, a scroll no longer falls back to the viewport, and the step no longer waits out the relocation window for a count that cannot make the place safe. Under `--strict-cache` it fails with `REPLAY_STALE` instead. Recordings already stored with such a place hand off too, and the next passing run records it again.
