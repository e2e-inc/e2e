---
'@e2e-dev/mobile-experimental': patch
---

Fix iOS simulator recordings that ended early in the browser when the screen stayed still at the end.

Videos from `screen.startRecording()` and the `video` option now play until the recording stopped.
