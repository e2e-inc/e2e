---
'e2e': patch
'@e2e-dev/core': patch
---

Stop offering the agent `screenshot`, `tap_at`, and the other point tools on a target whose engine captures no screenshots. An engine declares this with `pixels: false` on its handle, and custom executors read it from `ctx.target.screenshots`.
