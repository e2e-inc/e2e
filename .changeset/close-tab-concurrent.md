---
'@e2e-dev/core': patch
---

Two `close_tab` calls at once no longer close the last open tab. Tab closes take turns, so the second sees the first and fails with `ACTION_FAILED`.
