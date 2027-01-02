---
'@e2e-dev/mobile-experimental': patch
---

Fix Android `context.setPermission()` and `app.open({ permissions })` leaving group sibling permissions granted on `deny` and `reset` (`contacts`, `location`, `motion`, `photos`, and `media-library`), without widening `grant`.
