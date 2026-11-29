---
'@e2e-dev/electron': patch
---

A video recording ends in its close time when ffmpeg stops reading frames or a window never answers the start of its screencast; either used to hold the end of the test for good. A recording whose ffmpeg fails before it writes any video fails with `ENGINE_FAILURE` and leaves no empty file, and a capture of a window that loaded a page outside the app's directory while it was taken is dropped.
