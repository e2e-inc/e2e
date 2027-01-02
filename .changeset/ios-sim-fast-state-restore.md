---
'@e2e-dev/mobile-experimental': patch
---

Speed up `context.storage.get()` and `context.storage.set()` on iOS simulators. `set()` no longer waits about 10 seconds when the simulator keychain already matches the saved state.
