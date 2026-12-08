---
'@e2e-dev/bidi': patch
---

A `surfaceOf(engine)` surface belongs to the attempt that was running when it was made: once that attempt ends, `context()`, `userContext()`, `send`, and `on` throw `INVALID_STATE`, also after the next attempt has started, and a listener `on` added stops with the attempt. Before, a surface a test kept could send commands to the next test's tab. Call `surfaceOf` again inside each test.
