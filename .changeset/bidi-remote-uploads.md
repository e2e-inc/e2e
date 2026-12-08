---
'@e2e-dev/bidi': patch
---

`setInputFiles` with file paths on a hosted browser or `connect` sends the files' bytes, as `@e2e-dev/web` does, since the browser may not see the runner's disk: each file keeps its base name and takes the media type of its extension. The files may total 50 MB (`INVALID_ARGUMENT` beyond), and a directory there fails with `UNSUPPORTED_CAPABILITY`.
