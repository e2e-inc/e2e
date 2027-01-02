---
'@e2e-dev/mobile-experimental': patch
---

Fix `launch({ overrides: { device } })` and worker setup failing when another session holds the first matching device and a second device with the same name is free.
