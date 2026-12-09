---
'@e2e-dev/bidi': patch
---

A navigation that fails, such as one whose server drops the connection, now reports its own error, not "Download is starting", when the page it leaves starts a download in the meantime. Only a download of the URL the navigation requested, or of one of its redirects, makes it fail as a download.
