---
'@e2e-dev/bidi': patch
---

`app.screenshot()` takes the capture again when a navigation replaced the page under it, also when the navigation started before the capture did, instead of failing with `POLICY_DENIED`. This made the screenshot of a page that redirects in a loop fail now and then on Firefox.
