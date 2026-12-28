---
'e2e': patch
'@e2e-dev/core': patch
---

Name the broken rule when a hand-edited `.replay.yaml` recording has an invalid check. `e2e cache ls`, the step's cache detail, and the `REPLAY_STALE` error now read like `invalid verify[0].expected: must be a quoted string` instead of `invalid verify[0]`.
