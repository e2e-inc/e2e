---
'@e2e-dev/mobile-experimental': patch
---

Fix `screen.locator()` so an invalid selector such as `id=` fails the test with `INVALID_LOCATOR` and exit code 1.
