---
'@e2e-dev/desktop': patch
---

Fix macOS windows with very long tables or lists (such as Activity Monitor) truncating at 8,000 elements and failing locators with `NODE_STALE`.

Off-screen items in lists, tables, or outlines over 100 items are now deferred (omitted from observations; read within budget for locators) so toolbars, headers, search fields, and visible rows always read cleanly.
