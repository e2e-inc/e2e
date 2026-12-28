---
'@e2e-dev/electron': patch
---

Fix Electron videos losing their end when the app's window sat still for a few minutes before the test finished. The recording now encodes a still window as it goes, so `video/video.webm` is no longer cut short when ffmpeg runs out of time to finalize it.
