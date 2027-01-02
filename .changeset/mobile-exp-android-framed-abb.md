---
'@e2e-dev/mobile-experimental': patch
---

Fix a step passing when an Android phone lost its USB connection in the middle of a command, such as ending an app or changing a permission. The step now fails.
