---
'@e2e-dev/bidi': patch
---

On Chromium, `route.fetch()` sends a multipart upload with a binary file as the page sent it, and the route's `request.postData` holds the body's text. Both held the body as base64 text, so the server got `LS0tLS0t...` instead of the form.
