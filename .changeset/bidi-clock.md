---
'@e2e-dev/bidi': patch
---

The `browser` fixture of a `bidi()` target has `clock`, with `@e2e-dev/web`'s API: `install`, `fastForward`, `runFor`, `pauseAt`, `resume`, `setFixedTime`, and `setSystemTime`. It fakes `Date`, `performance`, timers, animation frames, and idle callbacks in every tab and frame of the attempt, and keeps them across navigation and `app.clearState()`.
