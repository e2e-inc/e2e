---
'@e2e-dev/electron': patch
---

Fix `APP_NOT_OPEN` leaving out the error and stack that the app's main script threw at load.

The message now quotes the last copy of a line that Electron prints twice, and up to 20 lines of stderr instead of 10.
