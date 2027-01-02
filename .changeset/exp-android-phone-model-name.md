---
'@e2e-dev/mobile-experimental': patch
---

Read Android device model names from `ro.product.model` (preserving hyphens like `SM-G991B` that `adb devices -l` replaces with spaces) and normalize hyphens when matching configured device names.
