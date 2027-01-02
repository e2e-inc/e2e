---
'@e2e-dev/mobile-experimental': patch
---

Read Android device model names from `ro.product.model` (preserving hyphens like `SM-G991B` that `adb devices -l` replaces with spaces) and fall back to `ro.kernel.qemu.avd_name` / `ro.kernel.qemu` on older Android 9-11 emulators.
