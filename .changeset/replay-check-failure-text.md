---
'e2e': patch
'@e2e-dev/core': patch
---

Fix replay check failures hiding what the screen shows. A `REPLAY_STALE` error under `--strict-cache`, a step's cache detail in reports, and the reply an agent gets for a rejected `verify` now name the failed check and the text on screen, such as `check 1 (exact) failed: the element shows "Could not add Delta", not "Added Delta"`.
