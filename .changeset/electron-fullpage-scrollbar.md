---
'@e2e-dev/electron': patch
---

Keep the right edge of a page in a `fullPage` or `clip` screenshot of an Electron window that shows a scrollbar. The window's scrollbars are hidden while the page is captured, so the image is as wide as the window and no longer cuts off the width of the scrollbar.
