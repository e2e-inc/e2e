---
'@e2e-dev/mobile-experimental': patch
---

Retry waking an asleep, unlocked Android screen during `unlock()` and `fold()` instead of polling without re-sending `WAKEUP` until timeout.
