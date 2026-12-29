---
'@e2e-dev/mobile': patch
---

Fix `fill` failing with `ENGINE_FAILURE` on a field whose app rewrites the text, such as a length limit that keeps the first characters. A field left empty, unchanged, or different on a second try fails with `ACTION_FAILED` and names what it showed.
