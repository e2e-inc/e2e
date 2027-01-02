---
'@e2e-dev/mobile-experimental': patch
---

Fix Android emulator `setLocation()`, `shake()`, `fold()`, and `setBiometrics()` failing when `$HOME` differs from the environment that started the emulator, and allow AVD names starting with `KO`.
