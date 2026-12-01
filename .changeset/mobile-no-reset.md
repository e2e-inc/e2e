---
'@e2e-dev/mobile': patch
---

Add `keepSessionsOpen` to `mobile()`: the run leaves its agent-device sessions open when it ends, with the app in the foreground, for suites moving from Appium's `appium:noReset`. A kept session is not reported as a failed close. Hosted devices are still released.
