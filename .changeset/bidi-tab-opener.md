---
'@e2e-dev/bidi': patch
---

When the active tab closes, the tab that opened it becomes active, else the open tab that was active most recently, as on `@e2e-dev/web`. Before, the tab just before it in the list did, so a popup that closed itself could leave a test on an unrelated tab.
