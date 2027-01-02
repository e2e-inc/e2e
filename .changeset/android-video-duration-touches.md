---
'@e2e-dev/mobile-experimental': patch
---

Fix Android videos that ended too early when the screen was still, or too late when it changed right before the end. They now last as long as the recording, so the step times in `trace.md` are in the video. `videoTouches: true` no longer leaves "Show taps" on after a killed run.
