---
'@e2e-dev/mobile-experimental': patch
---

Fix calls on a closed or missing mobile session to fail with `APP_NOT_OPEN` instead of `INVALID_ARGUMENT`, matching `@e2e-dev/mobile`.
