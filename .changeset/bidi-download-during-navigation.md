---
'@e2e-dev/bidi': patch
---

`app.open()` and `browser.goto()` no longer fail with "Download is starting" when the page they load starts a download of its own before its `load` event, such as an export page that clicks its download link. The page loads and the download is reported as any other. A navigation to a URL that answers with an attachment still fails that way, as on `@e2e-dev/web`.
