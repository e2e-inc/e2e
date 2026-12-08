---
'@e2e-dev/bidi': patch
---

A tap, click, or `scrollTo` works under a paused `browser.clock`. On a `bidi()` target it failed with `ACTION_FAILED`, since the engine waited for a frame on the page's timers, which the paused clock never runs.
