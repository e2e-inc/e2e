---
'@e2e-dev/mobile': minor
---

**Breaking:** `videoTouches` now defaults to `false`, so a mobile video is the plain screen unless you set `videoTouches: true`. Drawing the touch indicator ran while every recorded attempt's video stopped, including videos `retain-on-failure` then discarded, and could outlast `cleanupTimeout` and fail a run whose tests all passed.
