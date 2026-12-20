---
'@e2e-dev/web': patch
---

Fix `check()` and `uncheck()` on Chromium failing with `ACTION_FAILED` when the change closes its popup tab and a `change` handler on the box or one of its ancestors calls `event.stopPropagation()`, although the box ended in the wanted state.
