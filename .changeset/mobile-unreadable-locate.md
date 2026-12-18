---
'@e2e-dev/mobile': patch
---

Fix `toHaveCount(0)` and `toBeHidden()` passing while agent-device cannot read the mobile screen yet. An unreadable Android snapshot or an iOS app that is not running yet after launch now keeps those assertions polling until a readable capture arrives, and fails with `LOCATOR_NOT_FOUND` and the unreadable reason if none does before the timeout.
