---
'@e2e-dev/mobile-experimental': patch
---

Fix `fill()` refusing `sensitive` text and password fields with `UNSUPPORTED_CAPABILITY` on `apksim:` devices. A fill now sets the text inside the app, so apksim writes it to no log, and a fill longer than a field's `maxLength` no longer fails.
