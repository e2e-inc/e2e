---
'@e2e-dev/mobile': patch
---

Fix `app.open()` and `screen.navigate()` reading the lock screen instead of the app on an Android phone whose screen is off or locked. The phone is woken and unlocked, and a lock that asks for a PIN, pattern, or password fails with `TEST_SETUP_FAILED`.
