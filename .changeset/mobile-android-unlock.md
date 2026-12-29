---
'@e2e-dev/mobile': patch
---

Fix `app.open()` and `screen.navigate()` leaving an Android phone asleep or on its lock screen, so the test read the lock screen or nothing. The phone is woken and a swipe lock dismissed; a lock that asks for a PIN, pattern, or password fails with `TEST_SETUP_FAILED`.
