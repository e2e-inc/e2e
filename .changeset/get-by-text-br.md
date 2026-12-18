---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Fix `getByText` and `filter({ hasText })` on Chromium missing text split by a `<br>`: `getByText('Line one line two')` now finds `<p>Line one<br>line two</p>`, the text `textContent()` reads from it.

This departs from Playwright on purpose. A query that glued the two lines together, such as `getByText('Line oneline two')`, no longer matches. Firefox and WebKit are unchanged.
