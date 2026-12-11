---
'@e2e-dev/desktop': patch
---

Preserve the user's macOS clipboard across `ControlOrMeta+c` and `ControlOrMeta+x` shortcuts in desktop sessions.

Saved pasteboard items stay in memory (never logged or reported) and are restored when the last copying session closes, unless the user or app wrote something newer to the clipboard. App Copy buttons/menus and Windows are not covered. See [Clipboard](https://e2e.com/docs/reference/desktop#clipboard).
