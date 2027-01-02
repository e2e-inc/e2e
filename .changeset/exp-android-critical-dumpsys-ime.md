---
'@e2e-dev/mobile-experimental': patch
---

Pass `--dump-priority CRITICAL` to `dumpsys input_method` during Android `keyboard.dismiss()` checks so Android 12+ skips dumping the client app and IME service state, speeding up no-op `keyboard.dismiss()` by 9-31x.
