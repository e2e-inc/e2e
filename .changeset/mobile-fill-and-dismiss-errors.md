---
'@e2e-dev/mobile': patch
---

Fix a fill that finds no text input failing with `ENGINE_FAILURE` instead of `ACTION_FAILED`, so an agent step can go on.

`screen.keyboard.dismiss()` no longer says the keyboard gesture may have gone through when the device doesn't support it and none was sent.
