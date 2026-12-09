---
'@e2e-dev/bidi': patch
---

`setInputFiles` on a `bidi()` target takes in-memory files (`{ name, mimeType, buffer }`) and a directory for a `webkitdirectory` input, and refuses a missing path, a directory beside files, or the wrong kind for the input, as `@e2e-dev/web` does. On Firefox a directory fails with `UNSUPPORTED_CAPABILITY`: its `input.setFiles` takes files only.
