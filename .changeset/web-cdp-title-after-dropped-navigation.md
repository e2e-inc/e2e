---
'@e2e-dev/web': patch
---

Fix `screen.title()` in Chromium returning `""` right after a `screen.navigate()` that failed on a `204 No Content` response or a download. It now returns the title of the page the tab stays on.
