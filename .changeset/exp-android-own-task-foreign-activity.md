---
'@e2e-dev/mobile-experimental': patch
---

Recognize when an Android app's own visible task hosts a cross-package top activity (such as Settings Search, an in-task Custom Tab, or a sign-in flow) during `app.open()` instead of timing out with a misleading crash error.
