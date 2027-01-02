---
'@e2e-dev/mobile-experimental': patch
---

Report a nonexistent Android device serial or AVD passed to `mobile({ device })` as `ConfigurationError` (`INVALID_CONFIG`, matching iOS) instead of `INVALID_ARGUMENT`.
