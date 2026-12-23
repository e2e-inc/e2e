---
'@e2e-dev/web': patch
---

On Chromium, `hover()` no longer moves the pointer a second time when the target moves away on its first pointer move. Like Playwright, the hover now finishes after the one move that reached the target, so the app sees one pointer position.
