---
'@e2e-dev/mobile-experimental': patch
---

Fix `setOrientation()` on `apksim:` devices returning before the app finished laying out for the new orientation.

Reads and taps right after it could use positions or text from before the turn.
