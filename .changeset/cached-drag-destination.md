---
'@e2e-dev/core': patch
---

Fix cached point taps, hovers, and drags acting before the target control renders or when a duplicate control overlaps the recorded pixel.

Replay now waits until the recorded point lands inside its target control, stops if an ambiguous same-named control appears or overlaps the pixel, and never falls back from a recorded test ID to a same-named control without that ID.
