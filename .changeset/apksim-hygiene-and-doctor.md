---
'@e2e-dev/mobile-experimental': patch
---

Clear shared app storage (`sdcard/Android/data` and `sdcard/Android/media`) on `context.storage.clear()` for `apksim:` devices, list every directory other users can write in with one `chmod go-w` hint, and warn in `doctor` when a running `apksim:` app was started without the e2e helper.
