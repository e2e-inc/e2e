---
'@e2e-dev/desktop': patch
---

Add support for macOS menu bar status items and menu-bar-only apps with no Dock icon or window.

Each status item reads as a `menuitem` under a `menubar`; tapping it opens its menu or popover, whose items and controls appear in `screen`. `app.open()` no longer fails when an app has only status items.
