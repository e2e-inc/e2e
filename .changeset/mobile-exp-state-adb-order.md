---
'@e2e-dev/mobile-experimental': patch
---

Change Android session state `adb` lookup to check `ANDROID_HOME` before `ANDROID_SDK_ROOT`, matching the native driver.
