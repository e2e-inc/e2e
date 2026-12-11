---
'@e2e-dev/electron': patch
---

Improve `fill`, `check`, `selectOption`, and `setInputFiles` on `@e2e-dev/electron` for labels, `contenteditable`, custom switches, and directory uploads.

- `fill` and `check` on label text target the associated control; `fill` supports elements inside `contenteditable`; `check` reads `ElementInternals`, role lists, and uppercase `aria-checked`.
- `selectOption` looks up options after focusing the `<select>`, and elements detached by a focus handler fail with `ACTION_MAY_HAVE_COMMITTED`.
- `setInputFiles` preserves in-memory `mimeType`, supports single-directory uploads on `webkitdirectory` inputs (matching `web()`), and creates in-memory files in-page (so `webUtils.getPathForFile()` returns `""`; pass a disk path if your app needs one).
