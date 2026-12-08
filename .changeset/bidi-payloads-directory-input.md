---
'@e2e-dev/bidi': patch
---

`setInputFiles` refuses in-memory files (`{ name, mimeType, buffer }`) to an `<input webkitdirectory>` with `INVALID_ARGUMENT`, as `@e2e-dev/web` does, since that input takes a directory. Before, the files were set on it.
