---
'@e2e-dev/mobile-experimental': patch
---

Unpack native libraries on `apksim:` without group or world write permissions, remove staging directories left by interrupted runs, and name the host ABI when `app.install()` fails with `INSTALL_FAILED_NO_MATCHING_ABIS`.
