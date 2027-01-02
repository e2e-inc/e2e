---
'@e2e-dev/mobile-experimental': patch
---

Refuse off-screen Android `tapAt`, `multiTap`, `longPress`, and `hover` coordinates in the native driver before sending any touch, refreshing display dimensions first so rotated screens are handled accurately.
