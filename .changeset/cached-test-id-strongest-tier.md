---
'@e2e-dev/core': patch
---

Fix cached taps, hovers, and drags falling back to a same-named control without the recorded test ID when controls transiently change.

Replay keeps waiting for the recorded test ID (up to 15 seconds) and stops with `target-ambiguous` (`REPLAY_STALE` under `--strict-cache`) if it does not return.
