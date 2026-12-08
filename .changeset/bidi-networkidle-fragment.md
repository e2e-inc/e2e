---
'@e2e-dev/bidi': patch
---

`browser.goto(url, { waitUntil: 'networkidle' })` to a fragment of the page the tab shows, such as `/#panel`, waits for the requests the page still has open, as Playwright does. The document stays, so its open requests count; it returned after 500ms with them still running.
