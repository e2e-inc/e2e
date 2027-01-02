---
'@e2e-dev/mobile-experimental': patch
---

Clear stale `USER_SET` and `USER_FIXED` permission flags on Android 13+ when `setPermission(..., 'grant')` runs (including group siblings), so apps can still prompt for related permissions after a prior `deny`.
