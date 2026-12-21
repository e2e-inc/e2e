---
'@e2e-dev/web': patch
---

Fix `click({ position })` and `tap({ position })` in Chromium clicking whatever lies below a scroll container when the offset is outside the visible part of a large node, such as the lower half of a tall canvas. The browser now scrolls the offset point into view before it clicks, as Playwright does.
