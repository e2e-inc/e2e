---
'@e2e-dev/bidi': patch
---

On Chromium, `app.screenshot()` of a page that navigates under it no longer hangs until the step's timeout: a screenshot the browser leaves unanswered after the navigation is abandoned and taken again.
