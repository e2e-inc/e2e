---
'@e2e-dev/bidi': patch
---

Fix `dragTo` on `bidi()` targets so dragging a non-draggable container holding a default-draggable `<a>` or `<img>` runs a pointer drag without firing synthetic HTML5 drag events.
