---
'e2e': patch
'@e2e-dev/core': patch
---

Require engine `stopVideo` and `attachArtifact` paths to stay inside the attempt's artifact directory.

Absolute paths, `..` traversals escaping the directory, and malformed `stopVideo` or `screenshot` responses now fail with `ENGINE_FAILURE`.
