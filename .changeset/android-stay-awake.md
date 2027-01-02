---
'@e2e-dev/mobile-experimental': patch
---

Fix a plugged-in Android phone locking itself during a slow step, which failed the test with `LOCATOR_NOT_FOUND` on the lock screen. The phone gets its own "Stay awake" setting back when the session ends, also after a killed run. Listing connected Android devices takes about half the time.
