---
'@e2e-dev/mobile': patch
---

Add `device.isLocked()`, which reads whether the screen is locked without changing it, for tests that migrate from Appium's `driver.isLocked()`. It reads what the device reports through agent-device's `lock-screen status`: the keyguard on an Android phone or tablet, SpringBoard's lock state on an iOS simulator, the same state `device.lock()` and `device.unlock()` wait for. A device agent-device cannot lock, and an agent-device daemon older than 0.21.47, is `UNSUPPORTED_CAPABILITY`.
