---
'@e2e-dev/bidi': patch
---

`browser.goto(url, { waitUntil: 'networkidle' })` to a fragment of a page that has been idle, such as `/#foo`, returns at once, as on `@e2e-dev/web`. The 500ms quiet period now counts from when the page's last request ended, so the wait no longer starts it over and times out under a short budget.
