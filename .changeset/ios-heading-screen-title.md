---
'@e2e-dev/mobile': patch
---

On Revyl iOS devices (IDB), whose tree has no navigation bar, a screen's location takes its title from the first visible `Heading` in the top third of the screen, outside any web view, instead of anchoring on the bundle id alone; recordings made before this change re-record once (the start check misses with `wrong-context`, and `--strict-cache` runs fail with `REPLAY_STALE` until then).
