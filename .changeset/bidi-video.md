---
'@e2e-dev/bidi': patch
---

A `bidi()` target records video: the run's `video` option and `app.startRecording()` save the shown tab as a `.webm`, following it to a popup or after a restart. Chromium's frames come from its DevTools screencast, Firefox's from screenshots about ten times a second; ffmpeg encodes them (`E2E_FFMPEG_PATH`, a system ffmpeg with VP9, or a pinned build downloaded on the first recording).
