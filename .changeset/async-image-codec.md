---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Screenshots are now decoded, encoded, and compared off the main thread, on libuv's thread pool. A full-page screenshot used to block the worker's event loop for up to about 240 ms while it was encoded, which delayed engine messages, timers, and the runner's IPC. It now blocks it for about 3 ms, and each call takes the same time as before. Downscaling a screenshot for a model still resamples it on the main thread, which blocks the loop for about 40 ms on a full page.
