---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Move screenshot decode, resize, encode, and comparison off the main thread onto libuv's thread pool.

Full-page screenshot encoding now blocks the worker event loop for ~3 ms instead of up to ~240 ms, resize runs natively ~30% faster (~2 ms event loop block), and `@e2e-dev/desktop` window detection runs ~10 ms faster on Retina displays.
