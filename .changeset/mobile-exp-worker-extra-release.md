---
'@e2e-dev/mobile-experimental': patch
---

Fix extra mobile contexts releasing their device before in-flight work finishes, and make subsequent launches wait until that device is free.
