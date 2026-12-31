---
'@e2e-dev/electron': patch
---

Fix `check()` and `uncheck()` on `electron()` reading a native checkbox the page removed during the click. When the page puts a new box in its place, the action now reads the box the locator finds: it passes when that box shows the wanted state, and fails with `ACTION_FAILED` when it does not. When the page replaces the box after the action read it unchanged, the error now says the control was replaced, as on `web()`, not that the node went away.
