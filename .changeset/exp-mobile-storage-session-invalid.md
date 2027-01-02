---
'@e2e-dev/mobile-experimental': patch
---

Report malformed `storage.set()` payloads as `ConfigurationError` (`SESSION_INVALID`) and wrong-app or wrong-platform payloads as `SESSION_MISMATCH` instead of `APP_NOT_OPEN` (matching `@e2e-dev/web` and the documented error contract; these failures now exit with code 2 instead of 1).
