---
'e2e': patch
'@e2e-dev/core': patch
---

A video file an engine returns from `stopVideo`, and a file an engine fixture registers with `attachArtifact`, must be under the attempt's artifact directory. A path that is absolute or leads out of it now fails with `ENGINE_FAILURE`, and so does a `stopVideo` answer from an engine server that is not a list of video files and links.
