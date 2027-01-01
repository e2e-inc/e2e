---
'@e2e-dev/web': patch
---

Reduce worker memory footprint by sharing one lightweight crash-cleanup watchdog per worker instead of spawning separate Node.js watchdog processes for the browser and scratch directory.
